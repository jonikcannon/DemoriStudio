export type SiteSection = 'home' | 'products' | 'gallery' | 'services' | 'about' | 'contact' | 'booking';

export type NavKey = 'catalog' | 'services' | 'booking' | 'about' | 'shop';

export type ServiceItem = { label: string; price: string; details: string };
// The admin-editable part of a service; media, links, and icons stay in code.
export type ServiceDetails = { name: string; title: string; text: string; pricingTitle: string; tiers: ServiceItem[]; addons: ServiceItem[] };

// The 3D printing side of the business is sold through Etsy, not this site's
// own Stripe cart, so the nav item, footer link, and 3D Printing service card
// all point here.
export const ETSY_SHOP_URL = 'https://www.etsy.com/shop/Joniks3DPrintShop';

export type SiteContent = {
  site: {
    brand: string;
    title: string;
    description: string;
    contactEmail: string;
    footerText: string;
    logo: string;
    socialLinks: { label: string; url: string }[];
  };
  navigation: Record<NavKey, { label: string; visible: boolean }>;
  hero: {
    eyebrow: string;
    headline: string;
    intro: string;
    ctaLabel: string;
    ctaTarget: SiteSection;
    video: string;
    poster: string;
  };
  statement: { eyebrow: string; heading: string; copy: string };
  about: {
    eyebrow: string;
    heading: string;
    /** Rendered in italics right after `heading`, e.g. "Hi, I'm" + "Jonik." */
    headingEmphasis: string;
    paragraphs: string[];
    // Empty means "use the bundled portrait" until an admin uploads one.
    portrait: string;
    ctaLabel: string;
    // Highlights shown below the About copy; `image` is optional.
    features: { title: string; description: string; image: string }[];
  };
  // Admin edits to the services defined in AppComponent, matched by name.
  services: ServiceDetails[];
  work: any[];
  // Sites shown as screenshot cards on the Websites service.
  websites: { title: string; url: string; image?: string }[];
  // CSS custom properties applied at runtime (see AppComponent.applyTheme). The
  // defaults match the palette the stylesheets shipped with.
  theme: { primary: string; background: string; text: string };
  contact: { eyebrow: string; heading: string; email: string };
};

export const defaultSiteContent: SiteContent = {
  site: {
    brand: 'Demori Studios',
    title: 'Demori Studios',
    description: 'A thoughtful visual studio for people, places, and stories.',
    contactEmail: 'support@demori-studios.com',
    footerText: 'All rights reserved.',
    logo: '',
    socialLinks: []
  },
  navigation: {
    catalog: { label: 'Catalog', visible: true },
    services: { label: 'Services', visible: true },
    booking: { label: 'Book/Contact Us', visible: true },
    about: { label: 'About', visible: true },
    shop: { label: '3D Prints', visible: true }
  },
  hero: {
    eyebrow: 'Photography · Websites · Apps · 3D prints',
    headline: 'Made to make you look twice.',
    intro: 'Photography, aerials, websites, and apps for the places, people, and businesses worth remembering.',
    ctaLabel: 'Explore the catalog',
    ctaTarget: 'products',
    video: '',
    poster: ''
  },
  statement: {
    eyebrow: 'A different perspective',
    heading: 'Images with a sense of place and feeling.',
    copy: 'From the ground to the sky, we make photographs that feel both immediate and lasting.'
  },
  about: {
    eyebrow: 'BEHIND THE LENS',
    heading: "Hi, I'm",
    headingEmphasis: 'Jonik.',
    paragraphs: [
      "I'm a photographer and licensed drone pilot with a deep passion for capturing honest moments, striking light, and perspectives people do not usually get to see.",
      'While I am newer in my professional photography journey, I bring an exceptional eye for composition, timing, and storytelling that helps each shoot feel intentional and emotionally true.',
      'I also bring 15+ years of technology leadership across the full software development lifecycle, currently serving as an Application Delivery Manager, Senior QA Automation Engineer, and Team Lead.',
      'That technical experience shapes how I approach creative work: strong preparation, repeatable quality, precision in post-processing, and a client experience built on clear communication and dependable delivery.',
      'That same background is why the studio does more than photography. I design and build websites and apps -- including this site, the Fairview Community Center site, and the CasinoSims app on Google Play -- and run a 3D print shop that makes pieces to order, from shop designs to custom requests.',
      'Whether it is a portrait session, aerial coverage, a new website or app, or a one-off print, my goal is the same: work that feels personal, polished, and built to last.'
    ],
    portrait: '',
    ctaLabel: 'More about the studio',
    features: []
  },
  services: [],
  work: [],
  websites: [
    { title: 'Demori Studios', url: 'https://demori-studios.com', image: 'assets/websites/demori-studios-v2.jpg' },
    { title: 'Fairview Community Center', url: 'https://fairviewcommunitycenter.com', image: 'assets/websites/fairview-community-center.jpg' }
  ],
  theme: { primary: '#26362e', background: '#f4f2ec', text: '#1f211d' },
  contact: { eyebrow: "Let's make something", heading: "Have a story in mind? Let's talk.", email: 'support@demori-studios.com' }
};
