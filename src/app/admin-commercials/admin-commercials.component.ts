import { ChangeDetectionStrategy, ChangeDetectorRef, Component, Input, OnChanges, OnDestroy, SimpleChanges } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { getApiBaseUrl } from '../media-url';

type FormatId = 'landscape' | 'vertical';
type CommercialVideo = { url: string; clipUrl: string; duration: number; createdAt: string };
type Commercial = {
  status: 'queued' | 'generating' | 'finishing' | 'ready' | 'failed';
  stage?: string;
  error?: string;
  formats: Partial<Record<FormatId, CommercialVideo>>;
  showOnSite: boolean;
  etsyVideoId?: number;
  attachedAt?: string;
  attachedFormat?: FormatId;
};
type Listing = { id: string; title: string; price: number | null; currency: string; url: string; image: string; commercial: Commercial | null };
type Overview = {
  configured: boolean;
  model: string;
  resolution: string;
  clipSeconds: number;
  costPerVideo: number;
  dailyLimit: number;
  usedToday: number;
  formats: { id: FormatId; label: string }[];
  listingsError: string;
  listings: Listing[];
};
type Draft = { formats: Record<FormatId, boolean>; direction: string };

const ACTIVE = ['queued', 'generating', 'finishing'];
// The admin API shares the site-wide rate limit (150 requests / 15 min), so
// in-progress jobs are checked on gently.
const POLL_MS = 15000;

// Admin "Commercials" panel inside the Etsy tab: AI-made product videos for
// the shop's listings (server/commercials.js), which can then be attached to
// the Etsy listing, shown on this site, or downloaded for social media.
@Component({
  selector: 'app-admin-commercials',
  standalone: true,
  imports: [CommonModule, FormsModule],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './admin-commercials.component.html',
  styleUrl: './admin-commercials.component.css'
})
export class AdminCommercialsComponent implements OnChanges, OnDestroy {
  @Input() adminToken = '';

  private readonly api = getApiBaseUrl();
  overview: Overview | null = null;
  loading = false;
  error = '';
  filter = '';
  busy: Record<string, string> = {};
  drafts: Record<string, Draft> = {};
  open: Record<string, boolean> = {};
  private pollTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly changeDetector: ChangeDetectorRef) {}

  ngOnChanges(changes: SimpleChanges) {
    if (changes['adminToken'] && this.adminToken) void this.load();
  }

  ngOnDestroy() {
    clearTimeout(this.pollTimer);
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.adminToken}` };
    if (init.body) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${this.api}${path}`, { ...init, headers });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body?.error || `Request failed (${response.status}).`);
    return body as T;
  }

  async load() {
    clearTimeout(this.pollTimer);
    this.loading = true;
    this.refresh();
    try {
      this.overview = await this.request<Overview>('/admin/commercials');
      for (const listing of this.overview.listings) {
        this.drafts[listing.id] ??= { formats: { landscape: true, vertical: true }, direction: '' };
      }
    } catch (error) {
      this.error = error instanceof Error ? error.message : 'Could not load commercials.';
    }
    this.loading = false;
    if (this.overview?.listings.some(listing => this.isActive(listing))) {
      this.pollTimer = setTimeout(() => void this.load(), POLL_MS);
    }
    this.refresh();
  }

  private refresh() {
    this.changeDetector.markForCheck();
  }

  get visibleListings(): Listing[] {
    const words = this.filter.toLowerCase().split(/\s+/).filter(Boolean);
    const listings = this.overview?.listings || [];
    return words.length ? listings.filter(listing => words.every(word => listing.title.toLowerCase().includes(word))) : listings;
  }

  get withCommercials(): number {
    return (this.overview?.listings || []).filter(listing => this.hasVideo(listing)).length;
  }

  isActive(listing: Listing): boolean {
    return ACTIVE.includes(listing.commercial?.status || '');
  }

  hasVideo(listing: Listing): boolean {
    return Boolean(listing.commercial?.formats?.landscape || listing.commercial?.formats?.vertical);
  }

  video(listing: Listing, format: FormatId): CommercialVideo | undefined {
    return listing.commercial?.formats?.[format];
  }

  chosenFormats(listing: Listing): FormatId[] {
    const draft = this.drafts[listing.id];
    return (['landscape', 'vertical'] as FormatId[]).filter(format => draft?.formats[format]);
  }

  estimate(listing: Listing): string {
    return `$${((this.overview?.costPerVideo || 0) * this.chosenFormats(listing).length).toFixed(2)}`;
  }

  formatPrice(listing: Listing): string {
    if (listing.price === null) return '';
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: listing.currency || 'USD' }).format(listing.price);
  }

  downloadName(listing: Listing, format: FormatId): string {
    const slug = listing.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || listing.id;
    return `${slug}-${format}.mp4`;
  }

  async generate(listing: Listing) {
    const formats = this.chosenFormats(listing);
    if (!formats.length || !this.overview) return;
    const again = this.hasVideo(listing) ? ' This replaces its current commercial.' : '';
    const count = formats.length === 1 ? '1 video' : `${formats.length} videos`;
    if (!confirm(`Generate ${count} for "${listing.title}"? It costs about ${this.estimate(listing)} on your Google AI account, even if you don't keep it.${again}`)) return;
    await this.act(listing, 'Starting…', () => this.request(`/admin/commercials/${listing.id}/generate`, {
      method: 'POST',
      body: JSON.stringify({ formats, direction: this.drafts[listing.id]?.direction || '' })
    }));
  }

  async attach(listing: Listing) {
    const replacing = listing.commercial?.etsyVideoId ? ' It replaces the commercial attached earlier.' : '';
    if (!confirm(`Add this commercial to the Etsy listing "${listing.title}"? Etsy plays it without sound.${replacing}`)) return;
    await this.act(listing, 'Uploading to Etsy…', () => this.request(`/admin/commercials/${listing.id}/etsy`, { method: 'POST' }));
  }

  async toggleSite(listing: Listing, show: boolean) {
    await this.act(listing, show ? 'Adding to the site…' : 'Removing from the site…', () => this.request(`/admin/commercials/${listing.id}/site`, {
      method: 'POST',
      body: JSON.stringify({ show })
    }));
  }

  private async act(listing: Listing, label: string, action: () => Promise<unknown>) {
    this.busy[listing.id] = label;
    this.error = '';
    this.refresh();
    try {
      await action();
      await this.load();
    } catch (error) {
      this.error = `${listing.title}: ${error instanceof Error ? error.message : 'Something went wrong.'}`;
    }
    delete this.busy[listing.id];
    this.refresh();
  }
}
