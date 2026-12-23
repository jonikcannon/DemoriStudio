import { Component, ElementRef, HostListener, OnInit, ViewChild, ChangeDetectorRef, NgZone } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { WorkComponent } from './work/work.component';
import { GalleryComponent } from './gallery/gallery.component';
import { Service, ServicesComponent } from './services/services.component';
import { ContactFormComponent } from './contact-form/contact-form.component';
import { HomeHighlightsComponent } from './home-highlights/home-highlights.component';
import { AboutComponent } from './about/about.component';
import { MAX_DIGITAL_QUANTITY, MAX_PRINT_QUANTITY, Product, ProductEditPayload, ProductOrderPayload, ProductsComponent, printUnitPriceFor } from './products/products.component';
import { BookingComponent, BookingDateRequest, BookingRequest, BookingSlot } from './booking/booking.component';
import { BookingLookupComponent, BookingLookupResult } from './booking-lookup/booking-lookup.component';
import { AdminEtsyComponent, PENDING_DESIGN_KEY } from './admin-etsy/admin-etsy.component';
import { CartComponent, CartItem } from './cart/cart.component';
import { getApiBaseUrl, mediaUrl } from './media-url';
import { defaultSiteContent, ETSY_SHOP_URL, NavKey, ServiceDetails, SiteContent, SiteSection } from './site-content';
import { watermarkImage, WatermarkSettings } from './watermark';

type Work = { id?: string; image: string; title: string; type: string; size?: string; price?: number; mediaType?: 'image' | 'video' };
// `description` is written by hand in storage/media/descriptions.json and
// merged into the manifest at build time. Optional: undescribed media falls
// back to the title, which the manifest always supplies.
// price (cents), productDescription and details are shop edits made from the
// admin product editor; without them a gallery photo uses the defaults below.
type GalleryItem = { category: string; title: string; image: string; mediaType: 'image' | 'video'; description?: string; price?: number; productDescription?: string; details?: string };
type Inquiry = {
  id: string;
  name: string;
  email: string;
  service: string;
  message: string;
  status: 'new' | 'in-progress' | 'closed';
  createdAt: string;
  emailDelivered?: boolean;
  // 3D-print requests (server/print-requests.js); files are on the print share.
  printRequest?: {
    modelLink: string;
    quantity: number;
    size: string;
    colors: string;
    neededBy: string;
    files: { name: string; kind: 'model' | 'photo'; bytes: number }[];
    folder: string;
  };
};

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, FormsModule, WorkComponent, GalleryComponent, ServicesComponent, AboutComponent, ProductsComponent, CartComponent, BookingComponent, BookingLookupComponent, AdminEtsyComponent, ContactFormComponent, HomeHighlightsComponent],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css'
})
export class AppComponent implements OnInit {
  content: SiteContent = defaultSiteContent;
  private readonly defaultLogo = 'assets/brand/logo-mark.svg';
  get logoMark(): string { return this.content.site.logo || this.defaultLogo; }
  contentMediaUploading: { [key: string]: boolean } = {};
  private readonly categoryOrder = ['Nature', 'Others', 'Beach', 'Hikes', 'Aerial'];
  menuOpen = false;
  showAll = false;
  activeService = 'Aerial';
  activeGallery = 'All';
  // Hard-coded in the template rather than manifest-driven, so it needs the
  // same bucket resolution the manifest entries already carry.
  //
  // Deliberately NOT the aerial/ gallery file this was derived from. That one
  // is a 206 MB 4K HEVC original straight off the drone, and Chrome and Firefox
  // cannot decode HEVC in <video> at all -- it failed with MEDIA_ERR_SRC_NOT_
  // SUPPORTED and the hero sat black. This is an H.264 1080p re-encode at
  // 30 MB with +faststart, so it plays everywhere and starts on a short prefix.
  //
  // It lives in storage/media/hero/, which syncs to the bucket like any other
  // media but is skipped by the manifest: buildManifest() only walks the
  // folders in CATEGORIES, so the hero never becomes a gallery item or a
  // product.
  private readonly defaultHeroVideo = mediaUrl('assets/gallery/hero/hero-surf-rocky-shoreline.mp4');
  // Bundled rather than put in the bucket: watermark-media.js stamps every
  // image under assets/gallery/ regardless of folder, and a watermarked poster
  // flashing before an unwatermarked video looks like a bug.
  private readonly defaultHeroPoster = 'assets/hero-poster.jpg';
  // The defaults above apply until an admin uploads replacements through the
  // Site content form; uploaded files live outside assets/gallery/, so the
  // watermark script never touches them.
  get heroVideo(): string { return this.content.hero.video ? mediaUrl(this.content.hero.video) : this.defaultHeroVideo; }
  get heroPoster(): string { return this.content.hero.poster ? mediaUrl(this.content.hero.poster) : this.defaultHeroPoster; }
  get heroVideoLabel(): string {
    return this.content.hero.video ? 'Background video' : 'Aerial drone footage: surf breaking over a rocky shoreline';
  }
  activeSection: SiteSection = 'home';
  readonly navKeys: NavKey[] = ['catalog', 'services', 'booking', 'about', 'shop'];
  readonly etsyShopUrl = ETSY_SHOP_URL;
  adminOpen = false;
  adminView: 'content' | 'products' | 'inquiries' | 'bookings' | 'etsy' = 'content';
  etsyConnectResult: { ok: boolean; message: string } | null = null;
  private changeDetector: ChangeDetectorRef;
  private ngZone: NgZone;
  constructor(changeDetector: ChangeDetectorRef, ngZone: NgZone) {
    this.changeDetector = changeDetector;
    this.ngZone = ngZone;
  }
  uploadPreview = '';
  uploadFile?: File;
  product = { title: '', category: 'Print', galleryCategory: '', price: 95, description: '' };
  adminEmail = '';
  adminPassword = '';
  adminLoginSubmitting = false;
  adminToken = sessionStorage.getItem('demori_admin_token') || '';
  adminAuthProvider = sessionStorage.getItem('demori_admin_provider') || '';
  adminError = '';
  contentSaving = false;
  inquiries: Inquiry[] = [];
  inquiriesLoading = false;
  inquiriesError = '';
  inquirySearch = '';
  inquiryServiceFilter = 'all';
  inquiryStatusFilter: 'all' | 'new' | 'in-progress' | 'closed' = 'all';
  uploading = false;
  productsLoading = false;
  cartCheckingOut = false;
  cartFormError = '';
  digitalDeliveryEmail = '';
  deliveryUpdatesOptIn = false;
  isCartOpen = false;
  galleryLoading = true;
  galleryMediaLoaded = 0;
  galleryMediaTotal = 0;
  selectedMedia?: GalleryItem;
  isMediaViewerOpen = false;
  currentMediaIndex = -1;
  viewerVideoPlaying = false;
  aerialServiceVideos: string[] = [];
  promptDialogOpen = false;
  promptDialogTitle = '';
  promptDialogMessage = '';
  promptDialogMode: 'alert' | 'confirm' = 'alert';
  private promptDialogResolver?: (value: boolean) => void;
  galleryPrefetchCount = 0;
  private galleryPrefetchPending = false;
  galleryPrefetching = false;
  private readonly galleryPrefetchSize = 4;
  private readonly prefetchedMediaKeys = new Set<string>();
  @ViewChild('viewerVideo') viewerVideo?: ElementRef<HTMLVideoElement>;

  // Aruba reel in the home statement section. It lives in R2 next to the hero
  // video (assets/gallery/hero/ is skipped by the manifest, so it never becomes
  // a catalog item). The section comes and goes with *ngIf, so the observer is
  // re-armed each time the element appears.
  private readonly statementVideoSrc = mediaUrl('assets/gallery/hero/aruba-views-from-above-and-under-water.mp4');
  readonly statementVideoPoster = 'assets/statement-video-poster.jpg';
  readonly statementVideoLabel = 'Aruba from above and under water: drone footage of the coast at sunset, then reef fish over the sea floor';
  private statementVideoObserver?: IntersectionObserver;
  @ViewChild('statementVideo') set statementVideoRef(ref: ElementRef<HTMLVideoElement> | undefined) {
    this.statementVideoObserver?.disconnect();
    this.statementVideoObserver = undefined;
    const video = ref?.nativeElement;
    if (!video || typeof IntersectionObserver === 'undefined') return;
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    this.statementVideoObserver = new IntersectionObserver(entries => {
      const visible = entries.some(entry => entry.isIntersecting);
      if (visible && !video.getAttribute('src')) video.src = this.statementVideoSrc;
      if (reducedMotion) {
        // Leave it on the poster, with controls to play it on purpose.
        video.controls = true;
        return;
      }
      if (visible) video.play().catch(() => { video.controls = true; });
      else video.pause();
    }, { rootMargin: '200px 0px' });
    this.statementVideoObserver.observe(video);
  }
  private readonly api = getApiBaseUrl();
  private readonly productEditsStorageKey = 'demori_product_edits';
  private readonly hiddenProductImagesStorageKey = 'demori_hidden_product_images';
  private readonly digitalDeliveryEmailStorageKey = 'demori_digital_delivery_email';
  private readonly deliveryUpdatesOptInStorageKey = 'demori_delivery_updates_opt_in';
  private readonly defaultHiddenProductImageKeys = [
    'assets/gallery/about/portrait-in-the-green-hills.jpg'
  ];
  private readonly hiddenProductImageKeys = new Set<string>(this.defaultHiddenProductImageKeys);
  private galleryProductsReady = false;
  private apiProductsReady = false;
  private apiProducts: Product[] = [];
  private productEdits: Record<string, Omit<ProductEditPayload, 'id'>> = {};
  contactService = '';
  // Cached: a fresh array on every change detection would re-run the contact
  // form's ngOnChanges and reset the visitor's service choice.
  private serviceNameList?: string[];
  get serviceNames(): string[] { return this.serviceNameList ??= this.services.map(service => service.name); }

  // Defaults for every service. Titles, copy, and prices can be changed in the
  // admin panel (saved as content.services); see applyServiceEdits().
  private readonly defaultServices: Service[] = [
    {
      name: 'Digital prints',
      icon: '▦',
      title: 'Digital printing from product gallery items',
      text: 'Select any published image from the Products page and order professional digital prints with consistent color, archival paper options, and batch-ready pricing.',
      image: mediaUrl('assets/gallery/nature/lake-below-the-footbridge.jpg'),
      mediaType: 'image',
      // Mirrors PRINT_SIZE_OPTIONS in products.component.ts, which is what
      // checkout actually charges -- keep the two in sync by hand.
      pricingTitle: 'Comprehensive print pricing (up to 8 x 11)',
      tiers: [
        {
          label: '4 x 6 print',
          price: '$7 each',
          details: '10+ copies: $6 each, 25+ copies: $5.50 each, 50+ copies: $5 each.'
        },
        {
          label: '5 x 7 print',
          price: '$11 each',
          details: '10+ copies: $9.50 each, 25+ copies: $8.50 each, 50+ copies: $8 each.'
        },
        {
          label: '6 x 8 print',
          price: '$14.50 each',
          details: '10+ copies: $13 each, 25+ copies: $12 each, 50+ copies: $11 each.'
        },
        {
          label: '8 x 10 print',
          price: '$19 each',
          details: '10+ copies: $18 each, 25+ copies: $16 each, 50+ copies: $14.50 each.'
        },
        {
          label: '8 x 11 print',
          price: '$21.50 each',
          details: '10+ copies: $20 each, 25+ copies: $18 each, 50+ copies: $16 each.'
        }
      ],
      addons: [
        {
          label: 'Paper finish',
          price: 'Included',
          details: 'Choose matte, luster, or glossy at no additional cost.'
        },
        {
          label: 'Fine-art cotton paper upgrade',
          price: '+$4 per print',
          details: 'Available for 5 x 7 through 8 x 11 for gallery-grade output.'
        },
        {
          label: 'Color correction and retouch pass',
          price: '+$12 per image',
          details: 'One-time prep fee applied before bulk printing from the same image.'
        },
        {
          label: 'Rush turnaround (48 hours)',
          price: '+20% order total',
          details: 'Subject to production slot availability.'
        }
      ]
    },
    {
      name: 'Spaces',
      icon: '⌂',
      title: 'Residential real estate photography',
      text: 'MLS-ready interior and exterior coverage with consistent color, clean verticals, and agent-focused composition.',
      image: mediaUrl('assets/gallery/beach/catamaran-off-the-white-sand.jpg'),
      mediaType: 'image',
      pricingTitle: 'Photo package strategy',
      tiers: [
        { label: 'Starter/Basic (Under 1,500 sq. ft.)', price: '$150 - $225', details: '15-20 edited photos.' },
        { label: 'Standard (1,500-3,000 sq. ft.)', price: '$230 - $300', details: '25-35 edited photos.' },
        { label: 'Premium (3,000-5,000+ sq. ft.)', price: '$325 - $500+', details: '40+ images, advanced editing, and property grounds coverage.' }
      ],
      addons: [
        { label: 'AI twilight conversion', price: '$15 / image', details: 'Day-to-twilight enhancement for premium listing images.' },
        { label: '3D virtual tour add-on', price: '$100 - $200', details: 'Interactive walkthrough depending on property layout.' }
      ]
    },
    {
      name: 'Aerial',
      icon: '✦',
      title: 'Drone photography and aerial coverage',
      text: 'FAA-compliant aerial captures that highlight lot lines, neighborhood context, rooflines, and estate scale.',
      image: mediaUrl('assets/gallery/aerial/poolside-peninsula.mp4'),
      mediaType: 'video',
      poster: mediaUrl('assets/gallery/aerial/resort-bay-and-breakwater.jpg'),
      pricingTitle: 'Drone pricing strategy',
      tiers: [
        { label: 'Drone add-on to photo shoot', price: '$75 - $150', details: 'Adds 5-15 aerial images to a ground package.' },
        { label: 'Standalone aerial package', price: '$250 - $400', details: 'Dedicated flight for boundaries, roofs, or land context.' },
        { label: 'Commercial aerial hourly', price: '$150 - $300 / hour', details: 'Professional pilot time including flight planning and post.' }
      ],
      addons: [
        { label: 'Boundary mapping stills', price: 'Quoted per site', details: 'Overlay-ready orientation shots for larger parcels.' },
        { label: 'Construction progress revisit', price: 'Quoted per cadence', details: 'Scheduled repeat flights for project tracking.' }
      ]
    },
    {
      name: 'Portraits',
      icon: '◌',
      title: 'Outdoor portraits and personal branding',
      text: 'Natural-light portrait sessions for professionals, creatives, and personal brands with clean direction, relaxed pacing, and polished final edits.',
      image: 'assets/outdoor portrait.png',
      mediaType: 'image',
      pricingTitle: 'Portrait session pricing',
      tiers: [
        { label: 'Mini session', price: '$175 - $250', details: '20-30 minute outdoor session with 8 edited images.' },
        { label: 'Signature session', price: '$300 - $450', details: '60-minute session with multiple looks and 20 edited images.' },
        { label: 'Branding session', price: '$500+', details: 'Extended portrait coverage for teams, entrepreneurs, and campaign use.' }
      ],
      addons: [
        { label: 'Additional retouched images', price: '$15 / image', details: 'Expanded final gallery beyond the included delivery count.' },
        { label: 'Rush turnaround', price: '$75', details: '48-hour edit delivery for time-sensitive announcements or campaigns.' }
      ]
    },
    {
      name: 'Websites',
      icon: '▤',
      title: 'Custom website design and development',
      text: 'Clean, fast, easy-to-manage websites built around your photography, portfolio, or small business -- from a single landing page to a full multi-page site with booking and a shop.',
      image: mediaUrl('assets/gallery/nature/cloud-reflections-on-still-water.jpg'),
      mediaType: 'image',
      pricingTitle: 'Website pricing',
      tiers: [
        { label: 'Landing page', price: '$300 - $500', details: 'A single page with your story, contact details, and a clear call to action.' },
        { label: 'Business site', price: '$800 - $1,500', details: 'Multi-page site with a gallery, services, and booking or contact forms.' },
        { label: 'Custom build', price: '$1,500+', details: 'Bespoke design, e-commerce, or integrations beyond a standard site.' }
      ],
      addons: [
        { label: 'Ongoing updates and hosting', price: '$40 - $100 / month', details: 'Content updates, backups, and uptime monitoring after launch.' },
        { label: 'Domain and email setup', price: '$50', details: 'One-time setup for a custom domain and business email.' }
      ]
    },
    {
      name: 'Apps',
      icon: '◫',
      title: 'Custom app development',
      text: 'Web and mobile apps built around how your business actually runs -- booking and scheduling, customer portals, internal tools, and integrations with the services you already use, like Stripe, Google, and Etsy.',
      image: '',
      mediaType: 'image',
      featuredApp: {
        name: 'CasinoSims',
        tagline: 'Casino games and sports-betting simulator, with virtual chips only.',
        url: 'https://play.google.com/store/apps/details?id=com.casinosims.app',
        store: 'Google Play',
        icon: 'assets/apps/casinosims/icon.png',
        screenshots: [1, 2, 3, 4].map(n => `assets/apps/casinosims/screen-${n}.jpg`)
      },
      pricingTitle: 'App development pricing',
      tiers: [
        { label: 'Prototype / MVP', price: '$2,000 - $5,000', details: 'A focused first version with the core features, ready to put in front of real users.' },
        { label: 'Web app', price: '$5,000 - $15,000', details: 'A full web application with accounts, an admin dashboard, payments, and integrations.' },
        { label: 'Mobile app', price: '$10,000+', details: 'An iOS and Android app with a matching backend, through app store submission.' }
      ],
      addons: [
        { label: 'Hosting and maintenance', price: '$100 - $300 / month', details: 'Hosting, updates, security patches, and monitoring after launch.' },
        { label: 'New features', price: 'Quoted per feature', details: 'New screens, integrations, or workflows added after launch.' }
      ]
    },
    {
      name: '3D Printing',
      icon: '◇',
      title: '3D-printed pieces from the Etsy shop',
      text: "Browse 3D-printed designs from Jonik's 3D Print Shop, live from Etsy. Ordering, payment, and shipping are handled there, and custom requests are welcome.",
      // Live listings fill the media panel; with none (Etsy down or not
      // configured) an empty image shows a shop link panel instead.
      image: '',
      etsyListings: true,
      mediaType: 'image',
      pricingTitle: 'How ordering works',
      tiers: [
        { label: 'Shop listings', price: 'Priced per item', details: 'Click any item to see its options, shipping, and checkout on Etsy.' },
        { label: 'Custom requests', price: 'Quoted per design', details: 'Send a model link, your own STL file, or a photo through the contact form and we will reply with a quote.' }
      ],
      addons: [],
      link: ETSY_SHOP_URL,
      linkLabel: 'Shop on Etsy'
    }
  ];
  // What the site shows: the defaults with any saved admin edits applied.
  services: Service[] = this.defaultServices;
  // The admin editor's working copy, one per service, saved as content.services.
  serviceEdits: ServiceDetails[] = [];
  work: Work[] = [
    { title: 'Headland House', type: 'Aerial', size: 'tall', image: 'https://images.unsplash.com/photo-1494526585095-c41746248156?auto=format&fit=crop&w=1100&q=85' },
    { title: 'Quiet Morning', type: 'Portraits', image: 'https://images.unsplash.com/photo-1524504388940-b1c1722653e1?auto=format&fit=crop&w=1100&q=85' },
    { title: 'Salt & Stone', type: 'Spaces', image: 'https://images.unsplash.com/photo-1600585154340-be6161a56a0c?auto=format&fit=crop&w=1100&q=85' },
    { title: 'The Long Road', type: 'Aerial', image: 'https://images.unsplash.com/photo-1464822759023-fed622ff2c3b?auto=format&fit=crop&w=1100&q=85' },
    { title: 'Summer Ceremony', type: 'Portraits', image: 'https://images.unsplash.com/photo-1519741497674-611481863552?auto=format&fit=crop&w=1100&q=85' },
    { title: 'A Place To Gather', type: 'Spaces', image: 'https://images.unsplash.com/photo-1600566753086-00f18fb6b3ea?auto=format&fit=crop&w=1100&q=85' }
  ];
  products: Product[] = [];
  cart: CartItem[] = [];

  // --- booking ---
  bookingSlots: BookingSlot[] = [];
  bookingLoading = false;
  bookingSubmitting = false;
  bookingError = '';
  bookingPolicy = '';
  bookingHoldMinutes = 15;
  bookingRequestSubmitting = false;
  waitlistSubmitting = false;
  waitlistJoinedDate = '';
  // Kept in sync BY HAND with SERVICE_STARTING_PRICES in server/booking.js.
  // Digital prints is a mail-order product with no date/session, so it is not
  // offered when requesting a day to reserve with a deposit.
  readonly bookableServiceNames = ['Spaces', 'Aerial', 'Portraits'];

  // Self-service booking lookup (confirmation code + email), independent of
  // the booking-creation flow above. credentials are kept after a successful
  // lookup so a later action (pay balance, .ics download) can be re-verified
  // against them server-side without asking the visitor to retype anything --
  // see requireBookingMatch in server.js.
  bookingLookupLoading = false;
  bookingLookupError = '';
  bookingLookupResult: BookingLookupResult | null = null;
  bookingLookupPayBalanceSubmitting = false;
  private bookingLookupCredentials: { email: string; confirmationCode: string } | null = null;

  get bookingLookupIcsHref(): string {
    if (!this.bookingLookupResult || !this.bookingLookupCredentials) return '';
    const params = new URLSearchParams(this.bookingLookupCredentials);
    return `${this.api}/bookings/${encodeURIComponent(this.bookingLookupResult.id)}/calendar.ics?${params.toString()}`;
  }
  adminBookings: any[] = [];
  adminSlots: any[] = [];
  adminBookingError = '';
  adminBookingLoading = false;
  newSlot = {
    service: 'Aerial',
    date: '',
    range: 'day' as 'day' | 'week' | 'month',
    openTime: '09:00',
    closeTime: '17:00',
    sessionFee: 800,
    sessionMinutes: 120,
    gapMinutes: 30,
    location: '',
    unblockDay: false
  };
  readonly publishRangeOptions: Array<{ value: 'day' | 'week' | 'month'; label: string }> = [
    { value: 'day', label: 'Day' },
    { value: 'week', label: 'Week' },
    { value: 'month', label: 'Month' }
  ];
  adminBookingNotice = '';
  adminBlocks: any[] = [];
  adminUnblocks: any[] = [];
  adminWaitlist: any[] = [];
  waitlistNotifySubmittingDate = '';
  // A one-off exception to a recurring block: free a whole day (empty time) or a
  // single session so it can be published and booked. endDate, when set, turns
  // this into a bulk unblock across every day in [date, endDate] -- startTime
  // is ignored in that mode since a range unblocks whole days, not one
  // recurring time across many of them.
  newUnblock = { date: '', endDate: '', startTime: '', reason: '' };
  // Mon-Fri is the case this exists for: a day job that rules out weekday hours.
  newBlock = { weekdays: [1, 2, 3, 4, 5], startTime: '09:00', endTime: '17:00', reason: '' };
  readonly weekdayOptions = [
    { value: 1, label: 'Mon' }, { value: 2, label: 'Tue' }, { value: 3, label: 'Wed' },
    { value: 4, label: 'Thu' }, { value: 5, label: 'Fri' }, { value: 6, label: 'Sat' },
    { value: 0, label: 'Sun' }
  ];

  gallery: GalleryItem[] = [];
  get visibleWork() { return this.showAll ? this.work : this.work.slice(0, 4); }
  get visibleGallery() { return this.getVisibleGalleryItems(); }
  get visibleCatalogCategories() {
    return this.catalogCategories;
  }
  get catalogCategories() {
    const categories = Array.from(new Set(this.gallery
      .filter(item => item.mediaType === 'image')
      .map(item => item.category)));
    const orderedCategories = this.categoryOrder.filter(category => categories.includes(category));
    const remainingCategories = categories
      .filter(category => !this.categoryOrder.includes(category))
      .sort((left, right) => left.localeCompare(right));
    return ['All', ...orderedCategories, ...remainingCategories];
  }
  get editableCategoryOptions() {
    return this.catalogCategories.filter(category => category !== 'All');
  }
  private visibleProductsSource: Product[] | null = null;
  private visibleProductsCategory = '';
  private visibleProductsCache: Product[] = [];
  // Memoised on the catalogue array and the active category, both of which only
  // change in rebuildProducts()/changeGalleryCategory(). Two reasons this cannot
  // rebuild per change-detection pass: the filter is O(products x gallery) via
  // getGalleryCategoryByProductImage, and a fresh array reference would reset the
  // paging in the OnPush products component on every unrelated re-render.
  get visibleProducts(): Product[] {
    if (this.visibleProductsSource === this.products && this.visibleProductsCategory === this.activeGallery) {
      return this.visibleProductsCache;
    }
    this.visibleProductsSource = this.products;
    this.visibleProductsCategory = this.activeGallery;
    this.visibleProductsCache = this.products.filter(product => {
      if (this.activeGallery === 'All') return true;
      return (product.galleryCategory || this.getGalleryCategoryByProductImage(product.image)) === this.activeGallery;
    });
    return this.visibleProductsCache;
  }
  get canManageProducts() { return !!this.adminToken; }
  get cartCount() { return this.cart.reduce((total, item) => total + item.quantity, 0); }
  get activeCartItems() { return this.cart.filter(item => item.quantity > 0); }
  get activeCartCount() { return this.activeCartItems.reduce((total, item) => total + item.quantity, 0); }
  get cartTotal() { return this.cart.reduce((total, item) => total + item.price * item.quantity, 0); }
  get hasDigitalItemsInCart() { return this.activeCartItems.some(item => item.orderType === 'digital'); }
  get inquiryServiceOptions() { return Array.from(new Set(this.inquiries.map(inquiry => inquiry.service))).sort((a, b) => a.localeCompare(b)); }
  get filteredInquiries() {
    const search = this.inquirySearch.trim().toLowerCase();
    return this.inquiries.filter(inquiry => {
      if (this.inquiryServiceFilter !== 'all' && inquiry.service !== this.inquiryServiceFilter) return false;
      if (this.inquiryStatusFilter !== 'all' && inquiry.status !== this.inquiryStatusFilter) return false;
      if (!search) return true;
      return [inquiry.name, inquiry.email, inquiry.message].some(field => field.toLowerCase().includes(search));
    });
  }
  ngOnInit(): void {
    this.loadStoredProductEdits();
    this.loadStoredHiddenProductImages();
    this.loadStoredDeliveryPreferences();
    void this.loadContent();
    void this.loadGallery();
    void this.loadProducts();
    this.initGoogleSignIn();
    void this.handleBookingCheckoutReturn();
    this.handleEtsyConnectReturn();
    this.handleMakerWorldHandoff();
    // The bookmark reuses one named tab, so later hand-offs only change the hash.
    window.addEventListener('hashchange', () => this.handleMakerWorldHandoff());
  }

  makerWorldImportTick = 0;

  // The "Send to Demori" bookmark opens #mw=<base64 JSON of a MakerWorld
  // model>. Kept in sessionStorage so it survives the admin login, then
  // imported by the Etsy tab.
  private handleMakerWorldHandoff() {
    const match = window.location.hash.match(/^#mw=(.+)$/);
    if (!match) return;
    window.history.replaceState({}, '', `${window.location.pathname}${window.location.search}`);
    try {
      const bytes = Uint8Array.from(atob(decodeURIComponent(match[1])), char => char.charCodeAt(0));
      const json = new TextDecoder().decode(bytes);
      JSON.parse(json);
      sessionStorage.setItem(PENDING_DESIGN_KEY, json);
    } catch {
      return;
    }
    this.adminView = 'etsy';
    this.makerWorldImportTick++;
    this.openAdmin();
  }

  // The Etsy OAuth callback (/api/etsy/oauth/callback) lands back here with
  // ?etsy=connected or ?etsy=error&etsy_reason=...; reopen admin on the Etsy tab.
  private handleEtsyConnectReturn() {
    const params = new URLSearchParams(window.location.search);
    const status = params.get('etsy');
    if (status !== 'connected' && status !== 'error') return;

    const url = new URL(window.location.href);
    url.searchParams.delete('etsy');
    url.searchParams.delete('etsy_reason');
    window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);

    this.etsyConnectResult = status === 'connected'
      ? { ok: true, message: 'Etsy connected. You can now create listings.' }
      : { ok: false, message: `Etsy connection failed: ${params.get('etsy_reason') || 'unknown error'}` };
    this.adminView = 'etsy';
    this.openAdmin();
  }

  // Stripe sends the visitor back to success_url/cancel_url on
  // /api/booking/hold and /api/booking/request-hold -- there is no router to
  // catch that as a route, so this reads the plain query string instead. The
  // webhook (not this) is what actually confirms the booking; this only tells
  // the visitor what happened and gets them back to the Booking tab.
  private async handleBookingCheckoutReturn() {
    const params = new URLSearchParams(window.location.search);
    const status = params.get('booking');
    const knownStatuses = ['success', 'cancel', 'balance-paid', 'balance-cancel'];
    if (!status || !knownStatuses.includes(status)) return;

    // Strip the param immediately so a refresh cannot re-show the notice or
    // re-run this branch.
    const url = new URL(window.location.href);
    url.searchParams.delete('booking');
    window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);

    this.openBooking();
    if (status === 'success') {
      await this.showNotice(
        'Payment received -- your deposit is confirmed and the date is reserved. We will be in touch to confirm the details.',
        'Booking confirmed'
      );
    } else if (status === 'cancel') {
      await this.showNotice(
        'Checkout was cancelled. Your hold may still be active for a few more minutes if you want to try again.',
        'Checkout cancelled'
      );
    } else if (status === 'balance-paid') {
      await this.showNotice(
        'Payment received -- your balance is now paid in full. Look up your booking below if you would like a receipt.',
        'Balance paid'
      );
    } else {
      await this.showNotice('Checkout was cancelled. Your balance is still due.', 'Checkout cancelled');
    }
  }
  private async loadContent() {
    try {
      const response = await fetch(`${this.api}/content`);
      if (!response.ok) return;
      const incoming = await response.json();
      this.content = { ...defaultSiteContent, ...incoming };
      this.applyTheme();
      this.applyServiceEdits();
      this.changeDetector.detectChanges();
    } catch {
      // The tracked defaults keep the public shell usable while the API is unavailable.
    }
  }
  private loadStoredDeliveryPreferences() {
    try {
      const storedEmail = localStorage.getItem(this.digitalDeliveryEmailStorageKey);
      if (storedEmail) this.digitalDeliveryEmail = storedEmail;
      const storedOptIn = localStorage.getItem(this.deliveryUpdatesOptInStorageKey);
      this.deliveryUpdatesOptIn = storedOptIn === 'true';
    } catch {
      this.digitalDeliveryEmail = '';
      this.deliveryUpdatesOptIn = false;
    }
  }
  private initGoogleSignIn() {
    const w = window as any;
    if (!w.google?.accounts?.id) {
      setTimeout(() => this.initGoogleSignIn(), 100);
      return;
    }
    w.google.accounts.id.initialize({
      client_id: '352038115250-io37tumi7dseohtgklrlg435vpj2qddb.apps.googleusercontent.com',
      callback: (response: any) => this.handleGoogleResponse(response)
    });
  }
  private openPromptDialog(message: string, title: string, mode: 'alert' | 'confirm'): Promise<boolean> {
    this.promptDialogTitle = title;
    this.promptDialogMessage = message;
    this.promptDialogMode = mode;
    this.promptDialogOpen = true;
    return new Promise(resolve => {
      this.promptDialogResolver = resolve;
    });
  }
  private showNotice(message: string, title = 'Notice') {
    return this.openPromptDialog(message, title, 'alert').then(() => undefined);
  }
  private requestConfirmation(message: string, title = 'Confirm action') {
    return this.openPromptDialog(message, title, 'confirm');
  }
  onPromptDialogCancel() {
    if (!this.promptDialogOpen) return;
    this.promptDialogOpen = false;
    const resolver = this.promptDialogResolver;
    this.promptDialogResolver = undefined;
    resolver?.(false);
  }
  onPromptDialogConfirm() {
    if (!this.promptDialogOpen) return;
    this.promptDialogOpen = false;
    const resolver = this.promptDialogResolver;
    this.promptDialogResolver = undefined;
    resolver?.(true);
  }
  private handleGoogleResponse(response: any) {
    if (response.credential) {
      this.ngZone.run(() => {
        void this.googleLogin(response.credential);
      });
    }
  }
  renderGoogleSignInButton(containerId: string) {
    const w = window as any;
    if (w.google?.accounts?.id) {
      w.google.accounts.id.renderButton(
        document.getElementById(containerId),
        { theme: 'outline', size: 'large', width: '100%' }
      );
    }
  }
  private async loadGallery() {
    this.galleryLoading = true;
    this.galleryMediaLoaded = 0;
    this.galleryMediaTotal = 0;
    this.resetGalleryPrefetch();
    try {
      const response = await fetch('assets/gallery/gallery-manifest.json', { cache: 'no-store' });
      if (!response.ok) throw new Error('Gallery manifest unavailable');
      this.gallery = await response.json() as GalleryItem[];
      this.syncAerialServiceMedia();
    } catch (error) {
      // Leaves the shop empty too: the catalogue is built from this manifest.
      console.error('Gallery manifest could not be loaded; the gallery and shop will be empty.', error);
      this.gallery = [];
    }
    this.galleryProductsReady = true;
    this.rebuildProducts();
    this.resetGalleryLoading();
    this.queueGalleryPrefetch();
  }
  private syncAerialServiceMedia() {
    this.aerialServiceVideos = this.gallery
      .filter(item => item.category === 'Aerial' && item.mediaType === 'video')
      .map(item => item.image);
    if (!this.aerialServiceVideos.length) return;
    const aerialService = this.services.find(service => service.name === 'Aerial');
    if (!aerialService) return;
    aerialService.mediaType = 'video';
    aerialService.image = this.aerialServiceVideos[0];
  }
  private getVisibleGalleryItems() { return this.activeGallery === 'All' ? this.gallery : this.gallery.filter(item => item.category === this.activeGallery); }
  private slugify(value: string): string {
    return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'item';
  }
  private buildSku(prefix: string, title: string, category: string, seed: string): string {
    const categoryPart = this.slugify(category).slice(0, 8).toUpperCase();
    const titlePart = this.slugify(title).slice(0, 12).toUpperCase();
    const seedPart = this.slugify(seed).replace(/-/g, '').slice(-6).toUpperCase() || '000000';
    return `${prefix}-${categoryPart}-${titlePart}-${seedPart}`;
  }
  private normalizeProduct(raw: any): Product {
    const resolvedImage = String(raw.image || '');
    const resolvedMediaType = String(raw.mediaType || '').toLowerCase() === 'video' || /\.mp4(\?|$)/i.test(resolvedImage)
      ? 'video'
      : 'image';
    return {
      id: String(raw.id || ''),
      sku: String(raw.sku || this.buildSku('DMR', String(raw.title || 'Untitled'), String(raw.category || 'Digital'), String(raw.id || raw.image || ''))),
      title: String(raw.title || 'Untitled'),
      category: String(raw.category || 'Digital download'),
      description: typeof raw.description === 'string' ? raw.description : '',
      details: typeof raw.details === 'string' ? raw.details : '',
      image: resolvedImage,
      mediaType: resolvedMediaType,
      price: typeof raw.price === 'number' ? Math.round(raw.price / 100) : 20,
      checkoutEnabled: true,
      galleryCategory: typeof raw.galleryCategory === 'string' ? raw.galleryCategory : ''
    };
  }
  private makeGalleryProductId(item: GalleryItem): string {
    return `gallery-${item.category}-${item.title}-${item.image}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  }
  private buildGalleryProducts(): Product[] {
    return this.gallery
      .filter(item => !this.isHiddenProductImage(item.image))
      .map(item => ({
        id: this.makeGalleryProductId(item),
        sku: this.buildSku('DMR', item.title, item.category, item.image),
        title: item.title,
        category: item.mediaType === 'video' ? `${item.category} video lease` : `${item.category} digital image`,
        description: item.productDescription ?? (item.mediaType === 'video' ? 'Video lease license.' : ''),
        details: item.details || '',
        image: item.image,
        mediaType: item.mediaType,
        price: Number.isInteger(item.price) ? Math.round((item.price as number) / 100) : (item.mediaType === 'video' ? 100 : 20),
        checkoutEnabled: false
      }));
  }
  private applyProductEdit(product: Product): Product {
    const edits = this.productEdits[product.id];
    if (!edits) return product;
    return {
      ...product,
      title: edits.title || product.title,
      category: edits.category || product.category,
      description: edits.description || '',
      details: edits.details || '',
      price: edits.price > 0 ? Math.round(edits.price) : product.price
    };
  }
  private getProductImageKey(image: string): string {
    const strippedProtocol = image.replace(/^https?:\/\/[^/]+\/?/i, '');
    return strippedProtocol.replace(/^\/+/, '').toLowerCase();
  }
  private getGalleryCategoryByProductImage(image: string): string {
    const imageKey = this.getProductImageKey(image);
    const match = this.gallery.find(item => this.getProductImageKey(item.image) === imageKey);
    return match?.category || '';
  }
  private isGalleryImagePath(image: string): boolean {
    return this.getProductImageKey(image).startsWith('assets/gallery/');
  }
  private isHiddenProductImage(image: string): boolean {
    return this.hiddenProductImageKeys.has(this.getProductImageKey(image));
  }
  private rebuildProducts() {
    const galleryProducts = this.buildGalleryProducts();
    const apiImageProducts = this.apiProducts.filter(product => product.image && !this.isHiddenProductImage(product.image));
    const merged = new Map<string, Product>();
    galleryProducts.forEach(product => merged.set(this.getProductImageKey(product.image), product));
    apiImageProducts.forEach(product => merged.set(this.getProductImageKey(product.image), product));
    this.products = Array.from(merged.values()).map(product => this.applyProductEdit(product));
    this.productsLoading = !(this.galleryProductsReady && this.apiProductsReady);
  }
  private loadStoredProductEdits() {
    try {
      const stored = localStorage.getItem(this.productEditsStorageKey);
      if (!stored) return;
      const parsed = JSON.parse(stored) as Record<string, Omit<ProductEditPayload, 'id'>>;
      this.productEdits = parsed || {};
    } catch {
      this.productEdits = {};
    }
  }
  private saveStoredProductEdits() {
    localStorage.setItem(this.productEditsStorageKey, JSON.stringify(this.productEdits));
  }
  private loadStoredHiddenProductImages() {
    this.hiddenProductImageKeys.clear();
    this.defaultHiddenProductImageKeys.forEach(image => this.hiddenProductImageKeys.add(this.getProductImageKey(image)));
    try {
      const stored = localStorage.getItem(this.hiddenProductImagesStorageKey);
      if (!stored) return;
      const parsed = JSON.parse(stored) as string[];
      if (!Array.isArray(parsed)) return;
      parsed
        .filter(value => typeof value === 'string' && value.trim().length > 0)
        .forEach(value => this.hiddenProductImageKeys.add(this.getProductImageKey(value)));
    } catch {
      // Keep defaults only when storage is unavailable or malformed.
    }
  }
  private saveStoredHiddenProductImages() {
    const values = Array.from(this.hiddenProductImageKeys);
    localStorage.setItem(this.hiddenProductImagesStorageKey, JSON.stringify(values));
  }
  trackByCategory(_: number, category: string) { return category; }
  trackByProduct(_: number, product: Product) { return product.id; }
  // Admin "Published products" grid: the catalog runs to 150+ items, which was
  // rendering as one long scroll of thumbnails. Paged client-side since the
  // full list is already in memory (this.products) for the admin panel.
  readonly productsPageSize = 24;
  productsPage = 1;
  get totalProductPages(): number {
    return Math.max(1, Math.ceil(this.products.length / this.productsPageSize));
  }
  // Clamps on read rather than requiring every publish/delete call site to
  // remember to fix up the page number -- e.g. deleting the last item on the
  // last page must not strand the view on a now-empty page.
  get pagedProducts(): Product[] {
    const totalPages = this.totalProductPages;
    if (this.productsPage > totalPages) this.productsPage = totalPages;
    if (this.productsPage < 1) this.productsPage = 1;
    const start = (this.productsPage - 1) * this.productsPageSize;
    return this.products.slice(start, start + this.productsPageSize);
  }
  goToProductsPage(page: number) {
    this.productsPage = Math.min(Math.max(1, page), this.totalProductPages);
  }
  previousProductsPage() { this.goToProductsPage(this.productsPage - 1); }
  nextProductsPage() { this.goToProductsPage(this.productsPage + 1); }
  trackByInquiry(_: number, inquiry: Inquiry) { return inquiry.id; }
  trackByCartItem(_: number, item: CartItem) { return item.cartItemId; }
  trackByGalleryItem(_: number, item: GalleryItem) { return item.image; }
  trackByWorkItem(_: number, item: Work) { return item.id || item.image; }
  private async loadProducts() {
    this.apiProductsReady = false;
    this.productsLoading = true;
    try {
      const response = await fetch(`${this.api}/products`);
      if (!response.ok) throw new Error('Products unavailable');
      const rawProducts = await response.json() as unknown[];
      this.apiProducts = rawProducts
        .map(item => this.normalizeProduct(item))
        .filter(product => product.id && product.image);
    } catch (error) {
      console.error('Product API request failed; falling back to gallery-derived products only.', error);
      this.apiProducts = [];
    }
    this.apiProductsReady = true;
    this.rebuildProducts();
  }
  private resetGalleryLoading() {
    const visibleItems = this.getVisibleGalleryItems();
    this.galleryMediaTotal = Math.max(visibleItems.length, 1);
    this.galleryMediaLoaded = 0;
    this.galleryLoading = this.galleryMediaTotal > 0;
  }
  changeGalleryCategory(category: string) {
    if (category === this.activeGallery) return;
    this.activeGallery = category;
    // Switching category collapses the catalogue back to its first batch, so a
    // reader who had scrolled deep into the previous one would be left below
    // the end of a much shorter grid. Bring the controls back into view rather
    // than the grid itself, so the category tabs stay reachable for the next
    // switch.
    document.querySelector('.catalog-controls')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  onMediaLoaded() {
    if (!this.galleryLoading) return;
    this.galleryMediaLoaded += 1;
    if (this.galleryMediaLoaded >= Math.min(this.galleryMediaTotal, 4)) {
      this.galleryLoading = false;
    }
  }
  private resetGalleryPrefetch() {
    this.galleryPrefetchCount = 0;
    this.galleryPrefetchPending = false;
    this.galleryPrefetching = false;
    this.prefetchedMediaKeys.clear();
  }
  private queueGalleryPrefetch() {
    if (!this.gallery.length || this.galleryPrefetchPending) return;
    this.galleryPrefetchPending = true;
    this.galleryPrefetching = true;
    window.setTimeout(() => {
      this.prefetchGalleryMedia();
      this.galleryPrefetchPending = false;
      this.galleryPrefetching = false;
    }, 150);
  }
  private prefetchGalleryMedia() {
    if (!this.gallery.length) return;
    const gallerySection = document.getElementById('gallery');
    const nearGalleryBottom = !gallerySection || window.innerHeight + window.scrollY >= gallerySection.offsetTop + gallerySection.offsetHeight - 900;
    if (!nearGalleryBottom) return;
    const items = this.getVisibleGalleryItems();
    const nextItems = items.slice(this.galleryPrefetchCount, this.galleryPrefetchCount + this.galleryPrefetchSize);
    if (!nextItems.length) {
      this.galleryPrefetching = false;
      return;
    }
    nextItems.forEach(item => {
      const cacheKey = `${item.category}-${item.title}-${item.image}`;
      if (this.prefetchedMediaKeys.has(cacheKey)) return;
      this.prefetchedMediaKeys.add(cacheKey);
      if (item.mediaType === 'image') {
        const img = new Image();
        img.decoding = 'async';
        img.src = item.image;
      } else {
        const video = document.createElement('video');
        video.preload = 'metadata';
        video.src = item.image;
      }
    });
    this.galleryPrefetchCount += nextItems.length;
  }
  openMedia(item: GalleryItem) {
    const items = this.getVisibleGalleryItems();
    const index = items.findIndex(media => media.title === item.title && media.image === item.image);
    this.selectedMedia = item;
    this.currentMediaIndex = index;
    this.viewerVideoPlaying = false;
    this.isMediaViewerOpen = true;
  }
  openProductMedia(item: Product) {
    // Product.description is the commercial blurb ("Video lease license."),
    // not the photo caption. The caption lives on the manifest entry, so
    // recover it by image URL -- the one field a product and the gallery item
    // it was derived from always share.
    const source = this.gallery.find(media => media.image === item.image);
    this.selectedMedia = {
      category: item.category,
      title: item.title,
      image: item.image,
      mediaType: item.mediaType,
      description: source?.description
    };
    this.currentMediaIndex = -1;
    this.viewerVideoPlaying = false;
    this.isMediaViewerOpen = true;
  }
  closeMediaViewer() {
    this.selectedMedia = undefined;
    this.currentMediaIndex = -1;
    this.viewerVideoPlaying = false;
    this.isMediaViewerOpen = false;
  }
  showPreviousMedia() {
    if (!this.isMediaViewerOpen) return;
    const items = this.getVisibleGalleryItems();
    if (!items.length) return;
    const nextIndex = this.currentMediaIndex <= 0 ? items.length - 1 : this.currentMediaIndex - 1;
    this.selectedMedia = items[nextIndex];
    this.currentMediaIndex = nextIndex;
    this.viewerVideoPlaying = false;
  }
  showNextMedia() {
    if (!this.isMediaViewerOpen) return;
    const items = this.getVisibleGalleryItems();
    if (!items.length) return;
    const nextIndex = (this.currentMediaIndex + 1) % items.length;
    this.selectedMedia = items[nextIndex];
    this.currentMediaIndex = nextIndex;
    this.viewerVideoPlaying = false;
  }
  toggleViewerPlayback() {
    if (!this.viewerVideo || this.selectedMedia?.mediaType !== 'video') return;
    const video = this.viewerVideo.nativeElement;
    if (video.paused) {
      void video.play();
      this.viewerVideoPlaying = true;
    } else {
      video.pause();
      this.viewerVideoPlaying = false;
    }
  }
  onViewerVideoPlay() { this.viewerVideoPlaying = true; }
  onViewerVideoPause() { this.viewerVideoPlaying = false; }
  @HostListener('window:scroll')
  onWindowScroll() {
    this.queueGalleryPrefetch();
  }
  @HostListener('document:keydown', ['$event'])
  handleKeyboardEvent(event: KeyboardEvent) {
    // The prompt dialog renders above every other overlay (see
    // .prompt-dialog-backdrop's z-index), so while it's open it must own
    // every keystroke -- otherwise Escape/Enter here could also bubble down
    // into whatever modal it was opened on top of (e.g. a delete
    // confirmation raised from the admin panel).
    if (this.promptDialogOpen) {
      if (event.key === 'Escape') {
        event.preventDefault();
        this.onPromptDialogCancel();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        this.onPromptDialogConfirm();
      }
      return;
    }

    if (event.key === 'Escape') {
      // Close only the topmost overlay, in the same stacking order as their
      // z-index (admin modal above the cart drawer above the media viewer),
      // since more than one of these can be open at once -- e.g. opening the
      // cart, then Admin login from the header, leaves both mounted.
      if (this.adminOpen) { this.closeAdmin(); return; }
      if (this.isCartOpen) { this.closeCartView(); return; }
      if (this.isMediaViewerOpen) { this.closeMediaViewer(); return; }
      return;
    }

    if (!this.isMediaViewerOpen) return;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      this.showPreviousMedia();
      return;
    }
    if (event.key === 'ArrowRight') {
      event.preventDefault();
      this.showNextMedia();
      return;
    }
    if (event.key === ' ' && this.selectedMedia?.mediaType === 'video') {
      event.preventDefault();
      this.toggleViewerPlayback();
    }
  }
  // For (click) on real links. `(click)="menuOpen = false"` evaluates to false,
  // and Angular calls preventDefault() when a handler returns false, which
  // silently cancels the navigation.
  closeMenu(): void { this.menuOpen = false; }
  scrollTo(id: string) { document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' }); this.menuOpen = false; }
  openCartView() {
    this.isCartOpen = true;
    this.cartFormError = '';
    this.menuOpen = false;
  }
  closeCartView() {
    this.isCartOpen = false;
  }
  closeAdmin() {
    this.adminOpen = false;
  }
  openAdmin() {
    this.adminOpen = true;
    setTimeout(() => { this.renderGoogleSignInButton('google-signin-button'); }, 100);
    if (this.adminToken) {
      void this.loadAdminContent();
      void this.loadInquiries();
    }
  }
  setAdminView(view: 'content' | 'products' | 'inquiries' | 'bookings' | 'etsy') {
    this.adminView = view;
    if (view === 'products') this.productsPage = 1;
    if (view === 'content' && this.adminToken) void this.loadAdminContent();
    if (view === 'inquiries' && this.adminToken && !this.inquiries.length) {
      void this.loadInquiries();
    }
    if (view === 'bookings' && this.adminToken) {
      void this.loadAdminBookings();
    }
  }

  private adminHeaders() {
    return { Authorization: `Bearer ${this.adminToken}` };
  }

  private async loadAdminContent() {
    this.adminError = '';
    try {
      const response = await fetch(`${this.api}/admin/content`, { headers: this.adminHeaders() });
      const body = await response.json();
      if (!response.ok) throw new Error(body?.error || 'Could not load site content.');
      this.content = body.content || body;
      this.applyTheme();
      this.applyServiceEdits();
    } catch (error) {
      this.adminError = error instanceof Error ? error.message : 'Could not load site content.';
    }
  }

  async saveSiteContent() {
    if (!this.adminToken || this.contentSaving) return;
    this.contentSaving = true;
    this.adminError = '';
    try {
      const response = await fetch(`${this.api}/admin/content`, {
        method: 'PATCH',
        headers: { ...this.adminHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          site: this.content.site,
          navigation: this.content.navigation,
          hero: this.content.hero,
          statement: this.content.statement,
          about: { ...this.content.about, features: this.savableAboutFeatures() },
          websites: this.savableWebsites(),
          services: this.savableServiceEdits(),
          theme: this.content.theme,
          contact: this.content.contact
        })
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body?.error || 'Could not save site content.');
      this.content = body.content;
      this.applyTheme();
      this.applyServiceEdits();
    } catch (error) {
      this.adminError = error instanceof Error ? error.message : 'Could not save site content.';
    }
    this.contentSaving = false;
  }

  // Pushes the saved palette into the CSS custom properties every stylesheet
  // reads (see :root in src/styles.css). Setting them on the root element
  // overrides those defaults everywhere at once, with no rebuild -- and an
  // untouched theme is a no-op, since it equals the stylesheet's own defaults.
  private applyTheme() {
    const theme = this.content.theme || defaultSiteContent.theme;
    const root = document.documentElement.style;
    root.setProperty('--color-primary', theme.primary);
    root.setProperty('--color-background', theme.background);
    root.setProperty('--color-text', theme.text);
  }
  // Live preview while a picker is being dragged, before anything is saved.
  onThemeChange() { this.applyTheme(); }
  resetTheme() {
    this.content.theme = { ...defaultSiteContent.theme };
    this.applyTheme();
  }

  readonly heroCtaTargets: { value: SiteSection; label: string }[] = [
    { value: 'products', label: 'Catalog' },
    { value: 'services', label: 'Services' },
    { value: 'booking', label: 'Book/Contact Us' },
    { value: 'about', label: 'About' },
    { value: 'contact', label: 'Contact (bottom of Book/Contact Us)' }
  ];

  // The About copy is stored as a list of paragraphs, but edited as one
  // textarea with a blank line between paragraphs.
  get aboutBody(): string { return (this.content.about.paragraphs || []).join('\n\n'); }
  set aboutBody(value: string) {
    this.content.about.paragraphs = String(value || '').split(/\n\s*\n/).map(part => part.trim()).filter(Boolean);
  }

  addAboutFeature() {
    this.content.about.features = [...(this.content.about.features || []), { title: '', description: '', image: '' }];
  }
  removeAboutFeature(index: number) {
    this.content.about.features = (this.content.about.features || []).filter((_, i) => i !== index);
  }
  // A row left completely blank is an "Add" click the admin abandoned, not
  // content, so it is dropped rather than failing the whole save.
  private savableAboutFeatures() {
    return (this.content.about.features || [])
      .map(feature => ({ title: feature.title.trim(), description: feature.description.trim(), image: feature.image }))
      .filter(feature => feature.title || feature.description || feature.image);
  }

  addWebsite() {
    this.content.websites = [...(this.content.websites || []), { title: '', url: '', image: '' }];
  }
  uploadWebsiteImage(event: Event, index: number) {
    return this.pickAndUploadContentMedia(event, 'websiteImage', 'image', 15, value => (this.content.websites[index].image = value), `websiteImage-${index}`);
  }
  removeWebsite(index: number) {
    this.content.websites = (this.content.websites || []).filter((_, i) => i !== index);
  }
  moveWebsite(index: number, direction: -1 | 1) {
    const list = [...(this.content.websites || [])];
    const target = index + direction;
    if (target < 0 || target >= list.length) return;
    [list[index], list[target]] = [list[target], list[index]];
    this.content.websites = list;
  }
  private serviceDetails(service: Service): ServiceDetails {
    return {
      name: service.name,
      title: service.title,
      text: service.text,
      pricingTitle: service.pricingTitle,
      tiers: service.tiers.map(item => ({ ...item })),
      addons: service.addons.map(item => ({ ...item }))
    };
  }

  // Saved edits replace a service's copy and prices; media and links stay as
  // defined in code. Also resets the admin editor to what's now live.
  private applyServiceEdits() {
    const edits = new Map((this.content.services || []).map(edit => [edit.name, edit]));
    this.services = this.defaultServices.map(service => {
      const edit = edits.get(service.name);
      return edit ? { ...service, ...this.serviceDetails({ ...service, ...edit }) } : service;
    });
    this.serviceEdits = this.services.map(service => this.serviceDetails(service));
  }

  // Only services that differ from their defaults are stored, so later
  // changes to an untouched service's defaults still reach the site.
  private savableServiceEdits(): ServiceDetails[] {
    const clean = (items: ServiceDetails['tiers']) => items
      .map(item => ({ label: item.label.trim(), price: item.price.trim(), details: item.details.trim() }))
      .filter(item => item.label || item.price || item.details);
    return this.serviceEdits
      .map(edit => ({ ...edit, title: edit.title.trim(), text: edit.text.trim(), pricingTitle: edit.pricingTitle.trim(), tiers: clean(edit.tiers), addons: clean(edit.addons) }))
      .filter(edit => {
        const original = this.defaultServices.find(service => service.name === edit.name);
        return !original || JSON.stringify(edit) !== JSON.stringify(this.serviceDetails(original));
      });
  }

  readonly serviceItemLists = [
    { key: 'tiers' as const, label: 'Pricing', single: 'price' },
    { key: 'addons' as const, label: 'Add-ons and rates', single: 'add-on' }
  ];

  addServiceItem(edit: ServiceDetails, list: 'tiers' | 'addons') {
    edit[list] = [...edit[list], { label: '', price: '', details: '' }];
  }
  removeServiceItem(edit: ServiceDetails, list: 'tiers' | 'addons', index: number) {
    edit[list] = edit[list].filter((_, i) => i !== index);
  }
  resetServiceEdit(index: number) {
    const original = this.defaultServices.find(service => service.name === this.serviceEdits[index].name);
    if (original) this.serviceEdits[index] = this.serviceDetails(original);
  }

  private savableWebsites() {
    return (this.content.websites || [])
      .map(site => ({ title: site.title.trim(), url: site.url.trim(), image: site.image || '' }))
      .filter(site => site.title || site.url);
  }

  uploadSiteLogo(event: Event) {
    return this.pickAndUploadContentMedia(event, 'siteLogo', 'image', 5, value => (this.content.site.logo = value));
  }
  uploadHeroVideo(event: Event) {
    return this.pickAndUploadContentMedia(event, 'heroVideo', 'video', 45, value => (this.content.hero.video = value));
  }
  uploadHeroPoster(event: Event) {
    return this.pickAndUploadContentMedia(event, 'heroPoster', 'image', 15, value => (this.content.hero.poster = value));
  }
  uploadAboutPortrait(event: Event) {
    return this.pickAndUploadContentMedia(event, 'aboutPortrait', 'image', 15, value => (this.content.about.portrait = value));
  }
  uploadAboutFeatureImage(event: Event, index: number) {
    return this.pickAndUploadContentMedia(event, 'aboutFeature', 'image', 15, value => (this.content.about.features[index].image = value), `aboutFeature-${index}`);
  }

  // Limits mirror SITE_MEDIA_SLOTS in server.js, which enforces them for real;
  // checking here just avoids uploading tens of MB to be told no. `uploadingKey`
  // defaults to the slot, but the About features share one slot across a list,
  // so each passes its own key and only the row being uploaded shows progress.
  private async pickAndUploadContentMedia(
    event: Event,
    slot: string,
    kind: 'image' | 'video',
    maxMegabytes: number,
    apply: (path: string) => void,
    uploadingKey: string = slot
  ) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || !this.adminToken) return;
    if (!file.type.startsWith(`${kind}/`)) { this.adminError = `Please choose ${kind === 'video' ? 'a video' : 'an image'} file.`; return; }
    if (file.size > maxMegabytes * 1024 * 1024) { this.adminError = `Please choose a file smaller than ${maxMegabytes} MB.`; return; }
    this.contentMediaUploading = { ...this.contentMediaUploading, [uploadingKey]: true };
    this.adminError = '';
    try {
      const data = await file.arrayBuffer();
      const media = { name: file.name, mimeType: file.type, data: this.toBase64(data) };
      const response = await fetch(`${this.api}/admin/content-media`, {
        method: 'POST',
        headers: { ...this.adminHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ slot, media })
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body?.error || 'Upload failed.');
      apply(body.image);
    } catch (error) {
      this.adminError = error instanceof Error ? error.message : 'Upload failed.';
    } finally {
      this.contentMediaUploading = { ...this.contentMediaUploading, [uploadingKey]: false };
    }
  }

  mediaUrl(path: string): string { return mediaUrl(path); }

  openBooking() {
    this.activeSection = 'booking';
    this.menuOpen = false;
    // Always refetch rather than reusing a cached list: listOpenSlots already
    // excludes blocked times server-side, but a block added after this
    // visitor's first fetch (e.g. while they browsed elsewhere on the site)
    // would otherwise leave an now-blocked time sitting in the panel as if it
    // were still bookable, until a full page reload happened to clear it.
    void this.loadBookingSlots();
  }

  // Contact details and the inquiry form live at the bottom of the
  // Book/Contact Us page; service preselects the form (from the Services page).
  // Scrolls once the booking slots have rendered, since they push it down.
  async openContact(service?: string) {
    if (service) this.contactService = service;
    this.activeSection = 'booking';
    this.menuOpen = false;
    await this.loadBookingSlots().catch(() => undefined);
    setTimeout(() => document.getElementById('contact')?.scrollIntoView({ behavior: 'smooth' }), 50);
  }

  printFileNames(files: { name: string }[]): string {
    return files.map(file => file.name).join(', ');
  }

  // Opens the Services page on one service (home cards, footer links).
  openServiceTab(name: string) {
    this.activeService = name;
    this.activeSection = 'services';
    this.menuOpen = false;
    this.scrollToTop();
  }

  scrollToTop() {
    window.scrollTo({ top: 0 });
  }

  get featuredAppLink() {
    return this.services.find(service => service.featuredApp)?.featuredApp ?? null;
  }

  // Hero button target; 'booking' and 'contact' both open the combined page.
  goToSection(section: SiteSection) {
    if (section === 'contact') this.openContact();
    else if (section === 'booking') this.openBooking();
    else this.activeSection = section;
  }

  async onBookingLookup({ email, confirmationCode }: { email: string; confirmationCode: string }) {
    this.bookingLookupLoading = true;
    this.bookingLookupError = '';
    try {
      const response = await fetch(`${this.api}/bookings/lookup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, confirmationCode })
      });
      const body = await response.json();
      if (!response.ok) {
        this.bookingLookupError = body.error || 'Could not find that booking.';
        this.bookingLookupResult = null;
        this.bookingLookupCredentials = null;
        return;
      }
      this.bookingLookupResult = body.booking as BookingLookupResult;
      this.bookingLookupCredentials = { email, confirmationCode };
    } catch {
      this.bookingLookupError = 'Network error while looking up your booking.';
    } finally {
      this.bookingLookupLoading = false;
    }
  }

  onBookingLookupReset() {
    this.bookingLookupResult = null;
    this.bookingLookupCredentials = null;
    this.bookingLookupError = '';
  }

  async onBookingLookupPayBalance() {
    if (!this.bookingLookupResult || !this.bookingLookupCredentials || this.bookingLookupPayBalanceSubmitting) return;
    this.bookingLookupPayBalanceSubmitting = true;
    this.bookingLookupError = '';
    try {
      const response = await fetch(`${this.api}/bookings/${encodeURIComponent(this.bookingLookupResult.id)}/balance-checkout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(this.bookingLookupCredentials)
      });
      const body = await response.json();
      if (!response.ok) {
        this.bookingLookupError = body.error || 'Could not start checkout.';
        return;
      }
      window.location.href = body.url;
    } catch {
      this.bookingLookupError = 'Network error while starting checkout.';
    } finally {
      this.bookingLookupPayBalanceSubmitting = false;
    }
  }

  private async loadBookingSlots() {
    this.bookingLoading = true;
    this.bookingError = '';
    try {
      const response = await fetch(`${this.api}/booking/slots`, { cache: 'no-store' });
      if (!response.ok) throw new Error('Availability unavailable');
      const body = await response.json();
      this.bookingSlots = Array.isArray(body?.slots) ? body.slots : [];
      this.bookingPolicy = String(body?.refundPolicy || '');
      this.bookingHoldMinutes = Number(body?.holdMinutes) || 15;
    } catch (error) {
      console.error('Booking availability could not be loaded.', error);
      this.bookingSlots = [];
      this.bookingError = 'Availability could not be loaded. Please try again shortly.';
    }
    this.bookingLoading = false;
  }

  async onBookSlot(request: BookingRequest) {
    if (this.bookingSubmitting) return;
    this.bookingSubmitting = true;
    this.bookingError = '';
    try {
      const response = await fetch(`${this.api}/booking/hold`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request)
      });
      const body = await response.json();
      if (!response.ok || !body?.url) {
        // 409 means someone else took the date while this form was open, so the
        // listing on screen is stale -- refresh it rather than leaving a date
        // the visitor can never book.
        this.bookingError = String(body?.error || 'Could not start checkout. Please try again.');
        if (response.status === 404 || response.status === 409) await this.loadBookingSlots();
        return;
      }
      window.location.href = body.url;
    } catch (error) {
      console.error('Booking request failed.', error);
      this.bookingError = 'Could not reach the booking service. Please try again.';
    } finally {
      this.bookingSubmitting = false;
    }
  }

  // Nothing is published for this date yet, so there is no studio-set fee to
  // check out against -- the server creates the slot on demand, priced from
  // the service's starting rate, then this follows the exact same
  // hold-then-redirect-to-Stripe path as onBookSlot. Errors surface through
  // the same `error` input the paid flow already uses, and the request form's
  // fields are left as the visitor typed them so a failed attempt is a retry,
  // not a re-type.
  async onRequestDate(request: BookingDateRequest) {
    if (this.bookingRequestSubmitting) return;
    this.bookingRequestSubmitting = true;
    this.bookingError = '';
    try {
      const response = await fetch(`${this.api}/booking/request-hold`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request)
      });
      const body = await response.json();
      if (!response.ok || !body?.url) {
        this.bookingError = String(body?.error || 'Could not start checkout. Please try again.');
        return;
      }
      window.location.href = body.url;
    } catch (error) {
      console.error('Booking date request failed.', error);
      this.bookingError = 'Could not reach the booking service. Please try again.';
    } finally {
      this.bookingRequestSubmitting = false;
    }
  }

  async onJoinWaitlist(request: { date: string; name: string; email: string; phone: string; notes: string }) {
    if (this.waitlistSubmitting) return;
    this.waitlistSubmitting = true;
    this.bookingError = '';
    try {
      const response = await fetch(`${this.api}/booking/waitlist`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request)
      });
      const body = await response.json();
      if (!response.ok) {
        this.bookingError = String(body?.error || 'Could not join the waitlist. Please try again.');
        return;
      }
      this.waitlistJoinedDate = request.date;
    } catch (error) {
      console.error('Waitlist join failed.', error);
      this.bookingError = 'Could not reach the booking service. Please try again.';
    } finally {
      this.waitlistSubmitting = false;
    }
  }

  async notifyWaitlistForDate(date: string) {
    if (this.waitlistNotifySubmittingDate) return;
    this.waitlistNotifySubmittingDate = date;
    try {
      const response = await fetch(`${this.api}/admin/booking/waitlist/${encodeURIComponent(date)}/notify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.adminToken}` }
      });
      const body = await response.json();
      if (!response.ok) {
        this.adminBookingError = body.error || 'Could not notify the waitlist.';
        return;
      }
      await this.loadAdminBookings();
      // attempted > notified means at least one email failed (the mailer is
      // down, say) and that entry is still sitting there un-notified,
      // retriable by clicking Notify again -- tell the admin so a silent
      // partial failure isn't mistaken for a clean send.
      if (body.notified < body.attempted) {
        await this.showNotice(
          `Notified ${body.notified} of ${body.attempted}. The rest failed to send -- click Notify again once the issue is fixed.`,
          'Some notifications failed'
        );
      }
    } finally {
      this.waitlistNotifySubmittingDate = '';
    }
  }

  async removeWaitlistEntry(entry: any) {
    const response = await fetch(`${this.api}/admin/booking/waitlist/${encodeURIComponent(entry.id)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${this.adminToken}` }
    });
    if (response.ok) await this.loadAdminBookings();
  }

  private async loadAdminBookings() {
    if (!this.adminToken) return;
    this.adminBookingLoading = true;
    this.adminBookingError = '';
    try {
      const headers = { Authorization: `Bearer ${this.adminToken}` };
      const [bookingsRes, slotsRes, blocksRes, unblocksRes, waitlistRes] = await Promise.all([
        fetch(`${this.api}/admin/bookings`, { headers }),
        fetch(`${this.api}/admin/booking/slots`, { headers }),
        fetch(`${this.api}/admin/booking/blocks`, { headers }),
        fetch(`${this.api}/admin/booking/unblocks`, { headers }),
        fetch(`${this.api}/admin/booking/waitlist`, { headers })
      ]);
      if (!bookingsRes.ok || !slotsRes.ok || !blocksRes.ok || !unblocksRes.ok || !waitlistRes.ok) throw new Error('Booking data unavailable');
      this.adminBookings = (await bookingsRes.json())?.bookings || [];
      this.adminSlots = (await slotsRes.json())?.slots || [];
      this.adminBlocks = (await blocksRes.json())?.blocks || [];
      this.adminUnblocks = (await unblocksRes.json())?.unblocks || [];
      this.adminWaitlist = (await waitlistRes.json())?.entries || [];
    } catch (error) {
      console.error('Admin booking data could not be loaded.', error);
      this.adminBookingError = 'Could not load bookings.';
    }
    this.adminBookingLoading = false;
  }

  private parseDateKey(date: string): Date {
    const [year, month, day] = String(date).split('-').map(Number);
    return new Date(year, (month || 1) - 1, day || 1);
  }

  private formatDateKey(date: Date): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  // "Week" is 7 consecutive days starting on the chosen date. "Month" runs to
  // the end of that date's calendar month rather than a fixed 30-day span, so
  // starting mid-month reads as "publish the rest of it" -- the more useful
  // reading when the admin is filling a gap partway through a month.
  private publishRangeEndDate(date: string, range: 'day' | 'week' | 'month'): string {
    const start = this.parseDateKey(date);
    if (range === 'week') {
      const end = new Date(start);
      end.setDate(end.getDate() + 6);
      return this.formatDateKey(end);
    }
    if (range === 'month') {
      // Day 0 of the following month is the last day of this one.
      return this.formatDateKey(new Date(start.getFullYear(), start.getMonth() + 1, 0));
    }
    return date;
  }

  async createSlot() {
    this.adminBookingError = '';
    this.adminBookingNotice = '';
    if (!this.newSlot.date) {
      this.adminBookingError = 'Pick a date to publish.';
      return;
    }
    const endDate = this.publishRangeEndDate(this.newSlot.date, this.newSlot.range);
    const isRange = endDate !== this.newSlot.date;
    const response = await fetch(`${this.api}/admin/booking/slots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.adminToken}` },
      body: JSON.stringify({
        service: this.newSlot.service,
        date: this.newSlot.date,
        endDate: isRange ? endDate : undefined,
        openTime: this.newSlot.openTime,
        closeTime: this.newSlot.closeTime,
        // The form takes whole dollars; the API works in cents throughout.
        sessionFee: Math.round(Number(this.newSlot.sessionFee) * 100),
        sessionMinutes: Number(this.newSlot.sessionMinutes) || 0,
        gapMinutes: Number(this.newSlot.gapMinutes) || 0,
        location: this.newSlot.location,
        unblockDay: this.newSlot.unblockDay
      })
    });
    const body = await response.json();
    if (!response.ok) {
      this.adminBookingError = String(body?.error || 'Could not publish that day.');
      return;
    }
    // Say what the hours actually expanded to -- publishing a day (or range of
    // days) is the one admin action whose result is not obvious from the inputs.
    const skipped = Number(body?.skipped) || 0;
    const daysPublished = Number(body?.daysPublished) || 0;
    const unblockedDays = Number(body?.unblockedDays) || 0;
    const rangeNote = isRange ? ` across ${daysPublished} day${daysPublished === 1 ? '' : 's'}` : '';
    const unblockedNote = !body?.unblockedDay
      ? ''
      : isRange
        ? `${unblockedDays} day${unblockedDays === 1 ? '' : 's'} unblocked. `
        : 'Day unblocked. ';
    this.adminBookingNotice = unblockedNote
      + `Published ${body?.created} session${body?.created === 1 ? '' : 's'}${rangeNote}`
      + (skipped ? `, skipped ${skipped} already published or past.` : '.');
    this.newSlot.date = '';
    this.newSlot.unblockDay = false;
    await this.loadAdminBookings();
    this.bookingSlots = [];
  }

  toggleBlockWeekday(day: number) {
    const next = new Set(this.newBlock.weekdays);
    if (next.has(day)) next.delete(day); else next.add(day);
    this.newBlock.weekdays = Array.from(next).sort();
  }

  async createBlock() {
    this.adminBookingError = '';
    this.adminBookingNotice = '';
    if (!this.newBlock.weekdays.length) {
      this.adminBookingError = 'Pick at least one weekday to block.';
      return;
    }
    const response = await fetch(`${this.api}/admin/booking/blocks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.adminToken}` },
      body: JSON.stringify(this.newBlock)
    });
    const body = await response.json();
    if (!response.ok) {
      this.adminBookingError = String(body?.error || 'Could not add that block.');
      return;
    }
    const hidden = Number(body?.hiddenSessions) || 0;
    this.adminBookingNotice = hidden
      ? `Block added. It hides ${hidden} already published session${hidden === 1 ? '' : 's'}.`
      : 'Block added. No published sessions fall inside it.';
    await this.loadAdminBookings();
    this.bookingSlots = [];
  }

  async removeBlock(block: any) {
    if (!await this.requestConfirmation(`Stop blocking ${block.label}?`, 'Remove block')) return;
    const response = await fetch(`${this.api}/admin/booking/blocks/${encodeURIComponent(block.id)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${this.adminToken}` }
    });
    if (!response.ok) {
      this.adminBookingError = String((await response.json())?.error || 'Could not remove that block.');
      return;
    }
    await this.loadAdminBookings();
    this.bookingSlots = [];
  }

  async createUnblock() {
    this.adminBookingError = '';
    this.adminBookingNotice = '';
    if (!this.newUnblock.date) {
      this.adminBookingError = 'Pick a date to unblock.';
      return;
    }
    const date = this.newUnblock.date;
    const endDate = this.newUnblock.endDate;
    const isRange = !!endDate && endDate !== date;
    const startTime = isRange ? '' : this.newUnblock.startTime;

    const response = await fetch(`${this.api}/admin/booking/unblocks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.adminToken}` },
      body: JSON.stringify({ date, endDate: isRange ? endDate : undefined, startTime, reason: this.newUnblock.reason })
    });
    const body = await response.json();
    if (!response.ok) {
      this.adminBookingError = String(body?.error || 'Could not unblock that day or session.');
      return;
    }

    if (isRange) {
      const unblockedDays = Number(body?.unblockedDays) || 0;
      const skipped = Number(body?.daysSkippedNotBlocked) || 0;
      this.adminBookingNotice = unblockedDays
        ? `Unblocked ${unblockedDays} day${unblockedDays === 1 ? '' : 's'} from ${date} to ${endDate}`
          + (skipped ? ` (${skipped} already open, skipped).` : '.')
          + ' Days with no sessions published yet still need publishing above to become bookable.'
        : `Nothing to unblock from ${date} to ${endDate} -- none of those days are blocked.`;
    } else {
      // An unblock only lifts the block rule -- it cannot bring back a session
      // that publishDay skipped and never wrote a row for. Without this check
      // the admin sees "Unblocked" and reasonably assumes visitors can now
      // book it, when nothing on the public calendar actually changed.
      const alreadyBookable = this.adminSlots.some(slot => (
        slot.date === date && slot.status === 'open' && (!startTime || slot.startTime === startTime)
      ));
      if (alreadyBookable) {
        this.adminBookingNotice = startTime
          ? `Unblocked ${date} at ${startTime}. That session is bookable now.`
          : `Unblocked ${date}. Its sessions are bookable now.`;
      } else {
        this.newSlot.date = date;
        this.newSlot.range = 'day';
        this.newSlot.unblockDay = false;
        this.adminBookingNotice = `Unblocked ${date}${startTime ? ` at ${startTime}` : ''}, but no sessions are `
          + 'published for it yet, so nothing changed for visitors. Set hours above and click "Publish day +" to '
          + 'create them -- the date is already filled in.';
      }
    }
    this.newUnblock = { date: '', endDate: '', startTime: '', reason: '' };
    await this.loadAdminBookings();
    this.bookingSlots = [];
  }

  async removeUnblock(rule: any) {
    if (!await this.requestConfirmation(`Re-block ${rule.label}?`, 'Remove exception')) return;
    const response = await fetch(`${this.api}/admin/booking/unblocks/${encodeURIComponent(rule.id)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${this.adminToken}` }
    });
    if (!response.ok) {
      this.adminBookingError = String((await response.json())?.error || 'Could not remove that exception.');
      return;
    }
    await this.loadAdminBookings();
    this.bookingSlots = [];
  }

  // A blocked open session can be freed in place with a one-click unblock rule
  // matching its exact date + start time. Freeing a session that was never
  // created (because publishDay skipped it) needs the day re-published instead.
  async unblockSlot(slot: any) {
    this.adminBookingError = '';
    const response = await fetch(`${this.api}/admin/booking/unblocks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.adminToken}` },
      body: JSON.stringify({ date: slot.date, startTime: slot.startTime || '', reason: 'Unblocked from the sessions list' })
    });
    const body = await response.json();
    if (!response.ok) {
      this.adminBookingError = String(body?.error || 'Could not unblock that session.');
      return;
    }
    this.adminBookingNotice = `Unblocked ${slot.date}${slot.startTime ? ` at ${slot.startTime}` : ''}.`;
    await this.loadAdminBookings();
    this.bookingSlots = [];
  }

  async removeSlot(slot: any) {
    const label = slot.startTime ? `${slot.date} at ${slot.startTime}` : slot.date;
    if (!await this.requestConfirmation(`Remove ${label} from availability?`, 'Remove session')) return;
    const response = await fetch(`${this.api}/admin/booking/slots/${encodeURIComponent(slot.id)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${this.adminToken}` }
    });
    if (!response.ok) {
      this.adminBookingError = String((await response.json())?.error || 'Could not remove that session.');
      return;
    }
    await this.loadAdminBookings();
    this.bookingSlots = [];
  }

  async saveAgreedTime(booking: any, agreedTime: string) {
    const response = await fetch(`${this.api}/admin/bookings/${encodeURIComponent(booking.id)}/time`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.adminToken}` },
      body: JSON.stringify({ agreedTime })
    });
    if (response.ok) await this.loadAdminBookings();
  }

  async cancelBooking(booking: any) {
    const refundNote = booking.refundable
      ? 'The client is still inside the refund window, so the deposit should be refunded in Stripe.'
      : 'The refund window has passed, so the deposit is retained.';
    if (!await this.requestConfirmation(`Cancel ${booking.name}'s booking on ${booking.date}? ${refundNote}`, 'Cancel booking')) return;
    const response = await fetch(`${this.api}/admin/bookings/${encodeURIComponent(booking.id)}/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.adminToken}` }
    });
    if (!response.ok) {
      this.adminBookingError = 'Could not cancel that booking.';
      return;
    }
    await this.loadAdminBookings();
    this.bookingSlots = [];
  }

  markingBalancePaidId = '';
  async markBalancePaid(booking: any) {
    if (this.markingBalancePaidId) return;
    if (!await this.requestConfirmation(`Mark the balance for ${booking.name}'s booking on ${booking.date} as paid? Use this for cash, check, or in-person payment -- online payments are marked automatically.`, 'Mark balance paid')) return;
    this.markingBalancePaidId = booking.id;
    try {
      const response = await fetch(`${this.api}/admin/bookings/${encodeURIComponent(booking.id)}/balance/mark-paid`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.adminToken}` }
      });
      const body = await response.json();
      if (!response.ok) {
        this.adminBookingError = body.error || 'Could not mark the balance paid.';
        return;
      }
      await this.loadAdminBookings();
    } finally {
      this.markingBalancePaidId = '';
    }
  }

  formatMoney(cents: number): string {
    return `$${((Number(cents) || 0) / 100).toFixed(2)}`;
  }

  pickMedia(event: Event) {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (!file) return;
    this.uploadFile = file;
    this.uploadPreview = URL.createObjectURL(file);
  }
  async login() {
    if (this.adminLoginSubmitting) return;
    this.adminError = '';
    this.adminLoginSubmitting = true;
    try {
      const response = await fetch(`${this.api}/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: this.adminEmail, password: this.adminPassword }) });
      const body = await response.json();
      if (!response.ok) { this.adminError = body.error || 'Could not sign in.'; return; }
      this.adminToken = body.token; sessionStorage.setItem('demori_admin_token', body.token); this.adminAuthProvider = body.provider || 'password'; sessionStorage.setItem('demori_admin_provider', this.adminAuthProvider); this.adminPassword = '';
      void this.loadInquiries();
    } finally {
      this.adminLoginSubmitting = false;
    }
  }
  async googleLogin(token: string) {
    this.adminError = '';
    try {
      const response = await fetch(`${this.api}/admin/google-login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });
      const body = await response.json();
      if (!response.ok) { this.adminError = body.error || 'Google sign in failed.'; this.changeDetector.markForCheck(); return; }
      this.adminToken = body.token;
      this.adminAuthProvider = body.provider || 'google';
      sessionStorage.setItem('demori_admin_token', body.token);
      sessionStorage.setItem('demori_admin_provider', this.adminAuthProvider);
      void this.loadInquiries();
      this.changeDetector.markForCheck();
    } catch (err) {
      this.adminError = 'Network error. Please try again.';
      this.changeDetector.markForCheck();
    }
  }
  logout() {
    this.adminToken = '';
    this.adminAuthProvider = '';
    this.inquiries = [];
    this.inquiriesError = '';
    sessionStorage.removeItem('demori_admin_token');
    sessionStorage.removeItem('demori_admin_provider');
  }
  async loadInquiries() {
    if (!this.adminToken) return;
    this.inquiriesLoading = true;
    this.inquiriesError = '';
    try {
      const response = await fetch(`${this.api}/admin/inquiries`, {
        headers: { Authorization: `Bearer ${this.adminToken}` }
      });
      const body = await response.json();
      if (!response.ok) {
        this.inquiriesError = body.error || 'Could not load inquiries.';
        this.inquiriesLoading = false;
        return;
      }
      this.inquiries = (body.inquiries || []) as Inquiry[];
    } catch {
      this.inquiriesError = 'Network error while loading inquiries.';
    }
    this.inquiriesLoading = false;
  }
  async updateInquiryStatus(inquiryId: string, status: 'new' | 'in-progress' | 'closed') {
    if (!this.adminToken) return;
    const previous = this.inquiries.find(inquiry => inquiry.id === inquiryId);
    if (!previous || previous.status === status) return;
    this.inquiries = this.inquiries.map(inquiry => inquiry.id === inquiryId ? { ...inquiry, status } : inquiry);
    try {
      const response = await fetch(`${this.api}/admin/inquiries/${encodeURIComponent(inquiryId)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.adminToken}`
        },
        body: JSON.stringify({ status })
      });
      const body = await response.json();
      if (!response.ok) {
        this.inquiries = this.inquiries.map(inquiry => inquiry.id === inquiryId ? { ...inquiry, status: previous.status } : inquiry);
        this.inquiriesError = body.error || 'Could not update inquiry status.';
        return;
      }
      this.inquiries = this.inquiries.map(inquiry => inquiry.id === inquiryId ? body.inquiry as Inquiry : inquiry);
      this.inquiriesError = '';
    } catch {
      this.inquiries = this.inquiries.map(inquiry => inquiry.id === inquiryId ? { ...inquiry, status: previous.status } : inquiry);
      this.inquiriesError = 'Network error while updating inquiry status.';
    }
  }
  async deleteInquiry(inquiry: Inquiry) {
    if (!this.adminToken) return;
    if (!await this.requestConfirmation(`Delete the inquiry from ${inquiry.name}? This can't be undone.`, 'Delete inquiry')) return;
    try {
      const response = await fetch(`${this.api}/admin/inquiries/${encodeURIComponent(inquiry.id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${this.adminToken}` }
      });
      // 404 means it's already gone (e.g. deleted from another tab), which is
      // the state the admin asked for, so drop it from the list either way.
      if (!response.ok && response.status !== 404) {
        const body = await response.json().catch(() => ({}));
        this.inquiriesError = body.error || 'Could not delete this inquiry.';
        return;
      }
      this.inquiries = this.inquiries.filter(item => item.id !== inquiry.id);
      this.inquiriesError = '';
    } catch {
      this.inquiriesError = 'Network error while deleting the inquiry.';
    }
  }
  formatInquiryDate(value: string) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return date.toLocaleString();
  }
  async publishProduct() {
    if (!this.uploadFile || !this.product.title.trim() || !this.product.price) return;
    if (!this.product.galleryCategory) { this.adminError = 'Please choose the category this goes into.'; return; }
    if (this.uploadFile.size > 45 * 1024 * 1024) { this.adminError = 'Please choose a file smaller than 45 MB.'; return; }
    this.uploading = true; this.adminError = '';
    let body: any;
    let ok = false;
    try {
      const file = this.uploadFile;
      const media = { name: file.name, mimeType: file.type, data: this.toBase64(await file.arrayBuffer()) };
      // Photos go up twice: as chosen (the server keeps it private, as the
      // master a buyer is owed) and stamped, which is all the shop shows.
      let watermarked: { mimeType: string; data: string } | undefined;
      if (file.type.startsWith('image/')) {
        const marked = await watermarkImage(file, await this.loadWatermarkSettings());
        // Both copies travel base64-encoded in one JSON body, which the API
        // and nginx cap at 65 MB / 70 MB.
        if ((file.size + marked.size) * 4 / 3 > 62 * 1024 * 1024) {
          throw new Error('This photo is too large to upload with its watermarked copy. Please export it under 25 MB.');
        }
        watermarked = { mimeType: 'image/jpeg', data: this.toBase64(await marked.arrayBuffer()) };
      }
      const response = await fetch(`${this.api}/admin/products`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.adminToken}` }, body: JSON.stringify({ ...this.product, price: Math.round(this.product.price * 100), media, watermarked }) });
      body = await response.json().catch(() => ({}));
      ok = response.ok;
      if (!ok) this.adminError = body.error || 'Upload failed.';
    } catch (error) {
      this.adminError = error instanceof Error ? error.message : 'Upload failed.';
    } finally {
      this.uploading = false;
    }
    if (!ok) return;
    const publishedProduct = this.normalizeProduct(body);
    if (publishedProduct.image) {
      this.apiProducts.unshift(publishedProduct);
      this.rebuildProducts();
    }
    this.work.unshift({ ...body, type: body.category, price: body.price / 100 }); this.showAll = true; this.product = { title: '', category: 'Print', galleryCategory: '', price: 95, description: '' }; this.uploadFile = undefined; this.uploadPreview = ''; this.adminOpen = false; setTimeout(() => this.scrollTo('work'));
  }
  // Fetched each time rather than cached: it is one small request per
  // publish, and a WATERMARK_* change on the server then applies at once.
  private async loadWatermarkSettings(): Promise<WatermarkSettings> {
    const response = await fetch(`${this.api}/admin/watermark`, { headers: this.adminHeaders() });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body?.text) throw new Error(body?.error || 'Could not load the watermark settings.');
    return { text: String(body.text), style: body.style };
  }
  private toBase64(buffer: ArrayBuffer) { let binary = ''; const bytes = new Uint8Array(buffer); const chunk = 8192; for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk)); return btoa(binary); }
  async buy(item: Work) {
    if (!item.id) return;
    const response = await fetch(`${this.api}/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ productId: item.id })
    });
    const body = await response.json();
    if (response.ok) {
      window.location.assign(body.url);
      return;
    }
    await this.showNotice(body.error || 'Checkout is unavailable.', 'Checkout unavailable');
  }
  private getPrintCartItemId(item: ProductOrderPayload) {
    return `${item.product.id}::print::${item.printSize}`;
  }
  private getDigitalCartItemId(product: Product) {
    return `${product.id}::digital`;
  }
  private buildDigitalCartItem(product: Product): CartItem {
    return {
      cartItemId: this.getDigitalCartItemId(product),
      productId: product.id,
      sku: product.sku,
      title: product.mediaType === 'video' ? `${product.title} (video lease)` : `${product.title} (digital file)`,
      price: product.price,
      quantity: 1,
      image: product.image,
      mediaType: product.mediaType,
      orderType: 'digital',
      checkoutEnabled: !!product.checkoutEnabled,
      description: product.description || ''
    };
  }
  private addDigitalToCart(product: Product, quantity = 1) {
    const cartItemId = this.getDigitalCartItemId(product);
    const existing = this.cart.find(cartItem => cartItem.cartItemId === cartItemId);
    if (existing) {
      this.replaceCartItem(this.withCartQuantity(existing, existing.quantity + Math.max(1, Math.round(quantity || 1))));
      return;
    }
    const digitalItem = this.buildDigitalCartItem(product);
    digitalItem.quantity = Math.min(MAX_DIGITAL_QUANTITY, Math.max(1, Math.round(quantity || 1)));
    this.cart.unshift(digitalItem);
  }
  private buildPrintCartItem(item: ProductOrderPayload): CartItem {
    return {
      cartItemId: this.getPrintCartItemId(item),
      productId: item.product.id,
      sku: `${item.product.sku}-${item.printSize.toUpperCase()}`,
      title: `${item.product.title} (${item.printSize} print)`,
      price: item.printUnitPrice,
      quantity: Math.max(1, Math.round(item.quantity || 1)),
      image: item.product.image,
      mediaType: 'image',
      orderType: 'print',
      printSize: item.printSize,
      checkoutEnabled: false,
      description: item.product.description || ''
    };
  }
  addToCart(item: ProductOrderPayload) {
    this.cartFormError = '';
    if (item.includeDigitalCopy) {
      const digitalCartItemId = this.getDigitalCartItemId(item.product);
      if (!this.cart.some(cartItem => cartItem.cartItemId === digitalCartItemId)) {
        this.cart.unshift(this.buildDigitalCartItem(item.product));
      }
    }
    const cartItemId = this.getPrintCartItemId(item);
    const existing = this.cart.find(cartItem => cartItem.cartItemId === cartItemId);
    if (existing) {
      this.replaceCartItem(this.withCartQuantity(existing, existing.quantity + Math.max(1, Math.round(item.quantity || 1))));
      this.openCartView();
      return;
    }
    this.cart.unshift(this.withCartQuantity(this.buildPrintCartItem(item), item.quantity));
    this.openCartView();
  }
  // Print prices step down with quantity, so a print line is repriced whenever
  // its quantity moves; checkout charges by the same table on the server.
  private withCartQuantity(item: CartItem, quantity: number): CartItem {
    const max = item.orderType === 'print' ? MAX_PRINT_QUANTITY : MAX_DIGITAL_QUANTITY;
    const nextQuantity = Math.min(max, Math.max(1, Math.round(quantity || 1)));
    const price = item.orderType === 'print' && item.printSize ? printUnitPriceFor(item.printSize, nextQuantity) : item.price;
    return { ...item, quantity: nextQuantity, price };
  }
  private replaceCartItem(next: CartItem) {
    this.cart = this.cart.map(item => item.cartItemId === next.cartItemId ? next : item);
  }
  removeFromCart(cartItemId: string) {
    this.cartFormError = '';
    this.cart = this.cart.filter(item => item.cartItemId !== cartItemId);
  }
  updateCartQuantity(cartItemId: string, quantity: number) {
    this.cartFormError = '';
    this.cart = this.cart.map(item => item.cartItemId === cartItemId ? this.withCartQuantity(item, quantity) : item);
  }
  onDigitalDeliveryEmailChange(value: string) {
    this.digitalDeliveryEmail = value.trim();
    localStorage.setItem(this.digitalDeliveryEmailStorageKey, this.digitalDeliveryEmail);
    this.cartFormError = '';
  }
  onDeliveryUpdatesOptInChange(value: boolean) {
    this.deliveryUpdatesOptIn = !!value;
    localStorage.setItem(this.deliveryUpdatesOptInStorageKey, String(this.deliveryUpdatesOptIn));
  }
  async checkoutCart() {
    if (!this.activeCartItems.length) return;
    this.cartFormError = '';
    if (this.hasDigitalItemsInCart && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(this.digitalDeliveryEmail)) {
      this.cartFormError = 'Enter a valid email for digital media delivery.';
      return;
    }
    this.cartCheckingOut = true;
    try {
      const response = await fetch(`${this.api}/checkout/cart`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          digitalDeliveryEmail: this.hasDigitalItemsInCart ? this.digitalDeliveryEmail : undefined,
          digitalEmailOptIn: this.hasDigitalItemsInCart ? this.deliveryUpdatesOptIn : undefined,
          items: this.activeCartItems.map(item => {
            if (item.orderType === 'digital' && item.checkoutEnabled) {
              return { productId: item.productId, quantity: item.quantity, orderType: item.orderType };
            }
            return {
              quantity: item.quantity,
              orderType: item.orderType,
              // Fulfilment needs the size to print. A bundled digital copy is
              // already its own cart line (see addToCart), so this line never
              // carries one itself.
              printSize: item.printSize || '',
              includeDigitalCopy: false,
              preview: {
                sku: item.sku,
                title: item.title,
                description: item.description || '',
                price: Math.round(item.price * 100),
                image: item.image
              }
            };
          })
        })
      });
      const body = await response.json();
      if (!response.ok) {
        this.cartFormError = body.error || 'Cart checkout is unavailable.';
        return;
      }
      const checkoutUrl = typeof body.url === 'string' ? body.url : '';
      if (!checkoutUrl.startsWith('http')) {
        this.cartFormError = 'Checkout URL was not returned. Please try again.';
        return;
      }
      this.isCartOpen = false;
      this.cartFormError = '';
      window.location.assign(checkoutUrl);
    } catch {
      this.cartFormError = 'Could not reach checkout service. Ensure the API is running and try again.';
    } finally {
      this.cartCheckingOut = false;
    }
  }
  buyProduct(item: Product) {
    if (!item.id) return;
    this.addDigitalToCart(item, 1);
    this.openCartView();
  }
  buyPrintProduct(item: ProductOrderPayload) {
    this.addToCart(item);
  }
  async onPublishProduct(item: Product) {
    if (!this.canManageProducts) {
      await this.showNotice('Open Admin and sign in first, then publish this image for checkout.', 'Admin required');
      return;
    }
    const response = await fetch(`${this.api}/admin/products/from-gallery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.adminToken}` },
      body: JSON.stringify({
        title: item.title,
        category: item.category,
        description: item.description || '',
        details: item.details || '',
        price: Math.round((item.price || 20) * 100),
        mediaType: item.mediaType,
        image: item.image
      })
    });
    const body = await response.json();
    if (!response.ok) {
      await this.showNotice(body.error || 'Could not publish this product.', 'Publish failed');
      return;
    }
    const published = this.normalizeProduct(body);
    if (typeof body.details === 'string') published.details = body.details;
    published.checkoutEnabled = true;
    this.apiProducts.unshift(published);
    this.rebuildProducts();
  }
  async onDeleteProduct(item: Product) {
    if (!this.canManageProducts) {
      await this.showNotice('Only the Google admin account can delete products.', 'Admin required');
      return;
    }
    const confirmed = await this.requestConfirmation(`Delete "${item.title}" from products?`, 'Delete product');
    if (!confirmed) return;

    if (!item.checkoutEnabled) {
      this.hiddenProductImageKeys.add(this.getProductImageKey(item.image));
      this.saveStoredHiddenProductImages();
      delete this.productEdits[item.id];
      this.saveStoredProductEdits();
      this.rebuildProducts();
      return;
    }

    try {
      const response = await fetch(`${this.api}/admin/products/${encodeURIComponent(item.id)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${this.adminToken}` }
      });
      const body = await response.json();
      if (!response.ok) {
        await this.showNotice(body.error || 'Could not delete this product.', 'Delete failed');
        return;
      }
      this.apiProducts = this.apiProducts.filter(product => product.id !== item.id);
      delete this.productEdits[item.id];
      this.saveStoredProductEdits();
      this.rebuildProducts();
    } catch {
      await this.showNotice('Network error while deleting product.', 'Delete failed');
    }
  }
  // Edit form for a shop product in the admin "Published products" grid.
  adminEdit: { id: string; title: string; category: string; galleryCategory: string; price: number; description: string; isUpload: boolean; isGalleryOnly: boolean } | null = null;
  adminEditSaving = false;
  private readonly productTypes = ['Print', 'Digital download', 'Stock video', 'Fine art'];

  // The upload form's types, plus the product's own if it is something else
  // (a gallery-published product is e.g. "Beach digital image"), so opening
  // the form never silently changes it.
  productTypeOptions(current: string): string[] {
    return current && !this.productTypes.includes(current) ? [current, ...this.productTypes] : this.productTypes;
  }

  startAdminEdit(item: Product) {
    const isGalleryOnly = !item.checkoutEnabled;
    this.adminEdit = {
      id: item.id,
      title: item.title,
      category: item.category,
      // A gallery photo's tab is its gallery folder; changing it moves the file.
      galleryCategory: isGalleryOnly ? this.getGalleryCategoryByProductImage(item.image) : item.galleryCategory || '',
      price: item.price,
      description: item.description || '',
      isUpload: !this.isGalleryImagePath(item.image),
      isGalleryOnly
    };
  }

  async saveAdminEdit() {
    const edit = this.adminEdit;
    if (!edit || this.adminEditSaving) return;
    this.adminEditSaving = true;
    if (edit.isGalleryOnly) {
      // Same path as the catalog's Edit details: it moves the file when the
      // category changed, then saves the rest with the gallery entry.
      const existing = this.products.find(product => product.id === edit.id);
      await this.onSaveProductEdits({
        id: edit.id,
        title: edit.title.trim(),
        category: edit.galleryCategory,
        description: edit.description.trim(),
        details: existing?.details || '',
        price: Math.max(1, Math.round(Number(edit.price) || 1))
      });
      this.adminEditSaving = false;
      this.adminEdit = null;
      return;
    }
    const saved = await this.saveProductChanges(edit.id, {
      title: edit.title.trim(),
      category: edit.category,
      price: Math.round(Number(edit.price) * 100),
      description: edit.description.trim(),
      // A gallery photo's tab follows its gallery folder, not this record.
      ...(edit.isUpload ? { galleryCategory: edit.galleryCategory } : {})
    });
    this.adminEditSaving = false;
    if (saved) this.adminEdit = null;
  }

  // Inline rename row in the admin "Published products" grid, for
  // gallery-derived items only (see showsGalleryRename). Separate from the
  // fuller edit form on the catalog page (onSaveProductEdits), and persists
  // server-side via /api/admin/gallery/title rather than only to localStorage.
  galleryTitleEdits: Record<string, string> = {};
  galleryRenaming: Record<string, boolean> = {};

  showsGalleryRename(item: Product) {
    return !item.checkoutEnabled;
  }

  onGalleryTitleInput(item: Product, value: string) {
    if (value === item.title) delete this.galleryTitleEdits[item.image];
    else this.galleryTitleEdits[item.image] = value;
  }

  async renameGalleryProduct(item: Product) {
    if (!this.canManageProducts) {
      await this.showNotice('Only the Google admin account can rename items.', 'Admin required');
      return;
    }
    const title = (this.galleryTitleEdits[item.image] || '').trim();
    if (!title || title === item.title) return;
    this.galleryRenaming[item.image] = true;
    try {
      const response = await fetch(`${this.api}/admin/gallery/title`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.adminToken}` },
        body: JSON.stringify({ image: item.image, title })
      });
      const body = await response.json();
      if (!response.ok) {
        await this.showNotice(body.error || 'Could not rename this item.', 'Rename failed');
        return;
      }
      const imageKey = this.getProductImageKey(item.image);
      this.gallery = this.gallery.map(entry => (
        this.getProductImageKey(entry.image) === imageKey ? { ...entry, title } : entry
      ));
      delete this.galleryTitleEdits[item.image];
      this.rebuildProducts();
    } catch {
      await this.showNotice('Network error while renaming.', 'Rename failed');
    } finally {
      this.galleryRenaming[item.image] = false;
    }
  }

  async onSaveProductEdits(edit: ProductEditPayload) {
    if (!this.canManageProducts) {
      await this.showNotice('Only the Google admin account can edit product details.', 'Admin required');
      return;
    }
    const existing = this.products.find(product => product.id === edit.id);
    const previousCategory = existing ? this.getGalleryCategoryByProductImage(existing.image) : '';
    const nextCategory = edit.category.trim();
    // Where the photo lives after any move below; the move changes its path.
    let currentImage = existing?.image || '';

    if (existing && previousCategory && nextCategory && previousCategory !== nextCategory && this.isGalleryImagePath(existing.image)) {
      try {
        const response = await fetch(`${this.api}/admin/gallery/category`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.adminToken}`
          },
          body: JSON.stringify({ image: existing.image, category: nextCategory })
        });
        const body = await response.json();
        if (!response.ok) {
          await this.showNotice(body.error || 'Could not move media to the new category.', 'Category move failed');
          return;
        }

        const oldImageKey = this.getProductImageKey(existing.image);
        const nextRelativeImage = String(body.image || '').trim();
        const nextAbsoluteImage = String(body.absoluteImage || '').trim();

        this.gallery = this.gallery.map(item => {
          if (this.getProductImageKey(item.image) !== oldImageKey) return item;
          currentImage = nextRelativeImage || item.image;
          return {
            ...item,
            category: body.category || nextCategory,
            image: currentImage
          };
        });

        this.apiProducts = this.apiProducts.map(product => {
          if (this.getProductImageKey(product.image) !== oldImageKey) return product;
          return {
            ...product,
            image: nextAbsoluteImage || product.image,
            category: body.category || nextCategory
          };
        });
      } catch {
        await this.showNotice('Network error while moving media to the new category.', 'Category move failed');
        return;
      }
    }

    // A shop product (checkoutEnabled) lives in products.json: save it there,
    // so customers see the change and checkout charges the new price. Only
    // gallery-derived items, which have no server record, keep the old
    // per-browser edits.
    if (existing?.checkoutEnabled) {
      const changes: Record<string, unknown> = {
        title: edit.title,
        description: edit.description,
        details: edit.details,
        price: Math.max(1, Math.round(edit.price || 20)) * 100
      };
      // For an upload, the form's Category is its catalog tab. A gallery
      // photo's tab was already moved above, with the file itself.
      if (!this.isGalleryImagePath(existing.image)) changes['galleryCategory'] = nextCategory;
      await this.saveProductChanges(edit.id, changes);
      return;
    }

    // A gallery photo with no product record: its shop details are stored
    // with the gallery entry, at its post-move path.
    if (!currentImage || !this.isGalleryImagePath(currentImage)) return;
    await this.saveGalleryChanges(edit.id, currentImage, {
      title: edit.title,
      productDescription: edit.description,
      details: edit.details,
      price: Math.max(1, Math.round(edit.price || 20)) * 100
    });
  }

  // Saves a gallery photo's shop details and applies them to the loaded
  // gallery, which the catalog is rebuilt from.
  private async saveGalleryChanges(productId: string, image: string, changes: Record<string, unknown>): Promise<boolean> {
    try {
      const response = await fetch(`${this.api}/admin/gallery/details`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.adminToken}` },
        body: JSON.stringify({ image, ...changes })
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        await this.showNotice(body.error || 'Could not save this item.', 'Save failed');
        return false;
      }
      const key = this.getProductImageKey(image);
      this.gallery = this.gallery.map(item => {
        if (this.getProductImageKey(item.image) !== key) return item;
        const next: GalleryItem = { ...item };
        for (const [field, value] of Object.entries(changes)) {
          if (value === '' || value === null) delete (next as Record<string, unknown>)[field];
          else (next as Record<string, unknown>)[field] = value;
        }
        return next;
      });
      // Older per-browser edits would be layered over the saved values.
      delete this.productEdits[productId];
      this.saveStoredProductEdits();
      this.rebuildProducts();
      return true;
    } catch {
      await this.showNotice('Network error while saving this item.', 'Save failed');
      return false;
    }
  }

  // PATCHes a shop product and swaps the saved copy into the catalog. Returns
  // false, after telling the admin why, when the server refused it.
  private async saveProductChanges(id: string, changes: Record<string, unknown>): Promise<boolean> {
    try {
      const response = await fetch(`${this.api}/admin/products/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.adminToken}` },
        body: JSON.stringify(changes)
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        await this.showNotice(body.error || 'Could not save this product.', 'Save failed');
        return false;
      }
      const saved = this.normalizeProduct(body);
      this.apiProducts = this.apiProducts.map(product => product.id === id ? saved : product);
      // Older per-browser edits would otherwise be layered over the saved
      // values by applyProductEdit and hide them.
      delete this.productEdits[id];
      this.saveStoredProductEdits();
      this.rebuildProducts();
      return true;
    } catch {
      await this.showNotice('Network error while saving this product.', 'Save failed');
      return false;
    }
  }
}
