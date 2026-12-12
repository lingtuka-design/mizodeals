import { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestWaWebVersion, fetchLatestBaileysVersion, Browsers } from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import QRCode from 'qrcode';
import http from 'http';
import { Jimp } from 'jimp';
import sharp from 'sharp';
import fs from 'fs';
import path from 'path';

// Live in-memory activity logger
const recentLogs = [];
function addLog(level, ...args) {
  const time = new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' });
  const text = args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
  const prefix = level === 'error' ? '❌ ' : level === 'warn' ? '⚠️ ' : '';
  recentLogs.push(`[${time}] ${prefix}${text}`);
  if (recentLogs.length > 50) recentLogs.shift();
}

const origLog = console.log;
const origErr = console.error;
const origWarn = console.warn;
console.log = (...args) => {
  origLog(...args);
  addLog('info', ...args);
};
console.error = (...args) => {
  origErr(...args);
  addLog('error', ...args);
};
console.warn = (...args) => {
  origWarn(...args);
  addLog('warn', ...args);
};

const CHANNEL_INVITE_CODE = '0029VbE4k2N8fewji3I3Wa0t';
const API_URL = 'https://mizodeals.com/api/deals?status=active&limit=500';
const PRIORITY_ASINS = [];
const POSTED_FILE = path.join(process.cwd(), 'posted_deals.json');
const AUTH_DIR = path.join(process.cwd(), 'auth_info');
const SCRAPER_SOURCES = ['winterwear', 'amazon', 'myntra', 'winterwear', 'telegram', 'amazon', 'indiadesire', 'meesho', 'dealsmagnet', 'all'];
let currentSourceIndex = 0;
let hasSyncedAllAuth = false;

// Anti-Duplicate System: 48-hour rolling memory, multi-factor deduplication (ASIN, Deal ID, Title, Image), & Cloudflare D1 persistence
const POSTED_RETENTION_MS = 48 * 60 * 60 * 1000; // Keep in memory for 48 hours (prevents catalog exhaustion)
const MAX_POSTED_RECORDS = 2000;

function getTitleKey(title) {
  if (!title) return '';
  return title
    .toLowerCase()
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '')
    .replace(/&#39;/g, "'")
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 35);
}

function getImageKey(imageUrl) {
  if (!imageUrl || typeof imageUrl !== 'string') return '';
  try {
    const clean = imageUrl.split('?')[0].split('#')[0];
    const parts = clean.split('/').filter(Boolean);
    const lastPart = parts[parts.length - 1] || '';
    return lastPart.toLowerCase();
  } catch (e) {
    return imageUrl.slice(-40).toLowerCase();
  }
}

function getPostedRecords() {
  try {
    if (fs.existsSync(POSTED_FILE)) {
      const data = JSON.parse(fs.readFileSync(POSTED_FILE, 'utf8'));
      if (Array.isArray(data)) {
        const now = Date.now();
        const valid = data.filter((item) => {
          if (!item) return false;
          if (typeof item === 'string') return false; // discard untimed legacy string IDs
          if (typeof item === 'object') {
            if (!item.postedAt) return false;
            return now - item.postedAt < POSTED_RETENTION_MS;
          }
          return false;
        });
        return valid.slice(-MAX_POSTED_RECORDS);
      }
    }
  } catch (e) {}
  return [];
}

function getPostedLookup() {
  const records = getPostedRecords();
  const ids = new Set();
  const asins = new Set();
  const titles = new Set();
  const images = new Set();

  for (const item of records) {
    if (typeof item === 'string') {
      ids.add(item);
      if (/^[A-Z0-9]{10}$/i.test(item)) asins.add(item.toUpperCase());
    } else if (typeof item === 'object') {
      if (item.id) ids.add(item.id);
      if (item.asin) asins.add(item.asin.toUpperCase());
      if (item.titleKey) titles.add(item.titleKey);
      if (item.imageKey) images.add(item.imageKey);
    }
  }

  return { ids, asins, titles, images, recordsCount: records.length };
}

function isDealAlreadyPosted(deal, lookup) {
  if (!deal) return true;
  if (deal.id && lookup.ids.has(deal.id)) return true;
  if (deal.asin && lookup.asins.has(deal.asin.toUpperCase())) return true;
  const tKey = getTitleKey(deal.title);
  if (tKey && lookup.titles.has(tKey)) return true;
  const imgKey = getImageKey(deal.imageUrl);
  if (imgKey && lookup.images.has(imgKey)) return true;
  return false;
}

function recordPostedDeal(deal) {
  try {
    let records = getPostedRecords();
    const entry = {
      id: deal.id,
      asin: deal.asin ? deal.asin.toUpperCase() : undefined,
      title: deal.title,
      titleKey: getTitleKey(deal.title),
      imageKey: getImageKey(deal.imageUrl),
      productType: getProductType(deal),
      macroCategory: getMacroCategory(deal),
      category: deal.category || 'general',
      store: deal.store || 'amazon',
      postedAt: Date.now(),
    };

    const alreadyExists = records.some((r) => {
      if (typeof r === 'string') return r === deal.id || (deal.asin && r === deal.asin);
      return (
        r.id === deal.id ||
        (deal.asin && r.asin === deal.asin.toUpperCase()) ||
        (entry.titleKey && r.titleKey === entry.titleKey) ||
        (entry.imageKey && r.imageKey === entry.imageKey)
      );
    });

    if (!alreadyExists) {
      records.push(entry);
    }

    // Auto-remove fulfilled priority ASINs so they never repeat
    if (deal.asin) {
      const pIdx = PRIORITY_ASINS.indexOf(deal.asin.toUpperCase());
      if (pIdx !== -1) {
        PRIORITY_ASINS.splice(pIdx, 1);
        console.log(`🎯 Fulfilled and cleared ${deal.asin} from PRIORITY_ASINS queue`);
      }
    }

    if (records.length > MAX_POSTED_RECORDS) {
      records = records.slice(-MAX_POSTED_RECORDS);
    }

    const jsonStr = JSON.stringify(records, null, 2);
    fs.writeFileSync(POSTED_FILE, jsonStr);

    // Sync to Cloudflare D1 so restarts never wipe posted deals memory
    fetch('https://mizodeals.com/api/bot-auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: { 'posted_deals.json': jsonStr } }),
    }).catch(() => {});
  } catch (err) {
    console.error('Failed to record posted deal:', err.message);
  }
}

async function restorePostedDealsFromCloud() {
  if (fs.existsSync(POSTED_FILE)) return;
  try {
    console.log('📦 Local posted_deals.json missing. Restoring history from Cloudflare D1...');
    const authRes = await fetch('https://mizodeals.com/api/bot-auth', { signal: AbortSignal.timeout(15000) });
    if (authRes.ok) {
      const authData = await authRes.json();
      if (authData.success && authData.files && authData.files['posted_deals.json']) {
        fs.writeFileSync(POSTED_FILE, authData.files['posted_deals.json'], 'utf8');
        console.log(`✅ Restored posted_deals.json from Cloudflare D1!`);
      }
    }
  } catch (err) {
    console.warn('⚠️ Cloudflare D1 posted_deals.json restore notice:', err.message);
  }
}

function formatINR(amount) {
  return '₹' + amount.toLocaleString('en-IN');
}

function cleanTitle(str) {
  if (!str) return '';
  return str
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#8377;/g, '₹')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/buy\s+max\s+q(?:nty|ty)\s*:?/gi, '')
    .replace(/^[:\s\-\.\,]+|[:\s\-\.\,]+$/g, '')
    .trim();
}

function isMobilePhone(title) {
  if (!title) return false;
  const t = title.toLowerCase();
  if (/(?:cover|case|tempered|guard|skin|cable|charger|adapter|pouch|holder|stand|mount|lens\s*protector|stylus|strap|screen\s*protector|earbud|headphone|earphone|neckband|tws|smartwatch|watch|speaker)/i.test(t)) {
    return false;
  }
  return /\b(?:smartphone|mobile\s*phone|5g\s*phone|iphone(?:\s*(?:1[1-7]|se))?|galaxy\s*(?:s\d{2}[a-z]*|m\d{2}[a-z]*|a\d{2}[a-z]*|f\d{2}[a-z]*|z\s*(?:fold|flip)\d*|\w+)|redmi(?:\s*(?:note|\d{1,2}[a-z]*|c\d{1,2}|a\d{1,2}|\w+))?|realme(?:\s*(?:narzo|\d{1,2}[a-z]*|gt|p\d|c\d{1,2}|\w+))?|poco(?:\s*(?:c|m|x|f)\d{1,2}[a-z]*|\w+)?|oneplus(?:\s*(?:nord|\d{1,2}[a-z]?|\w+))?|iqoo(?:\s*(?:z|neo|\d{1,2}[a-z]*|\w+))?|motorola|moto\s*(?:edge|g\d{2})|pixel\s*(?:[6-9]|1[0-2])|vivo\s*(?:t\d|y\d|v\d|x\d|\w+)|oppo\s*(?:a\d|k\d|reno|find|\w+)|nothing\s*phone)\b/i.test(t);
}

function isSummerWear(title) {
  if (!title) return false;
  if (isActualWinterwear(title)) return false;
  return /\b(?:t-?shirts?|t\s+shirts?|tees?|polo\s*(?:t-?shirt|shirt|tee|neck)?|half\s*sleeves?|short\s*sleeves?|cap\s*sleeves?|sleeveless|crop\s*tops?|tank\s*tops?|camisoles?|spaghetti\s*straps?|halter\s*neck|tube\s*tops?|off\s*shoulders?|backless|bralettes?|strappy\s*tops?|smocked|flared\s*sleeves?\s*top|peplum\s*tops?|chiffon\s*tops?|georgette\s*tops?|summer\s*(?:wear|dress|top|shirt|pant|collection|casual)|beach\s*wear|swim\s*suit|swim\s*wear|bikini|sundress|sun\s*dress|slip\s*dress|rompers?|playsuits?|shorts?|bermudas?|capris?|boxers?|boardshorts?|cotton\s*shorts?|denim\s*shorts?|cargo\s*shorts?|gym\s*shorts?|running\s*shorts?|nighty|nightgown|flip\s*-?flops?|sliders?|sandals?|slippers?|chappals?|floaters?|open\s*toe|linen\s*shirts?)\b/i.test(title);
}

function isActualWinterwear(title) {
  if (!title) return false;
  if (/(?:lamination|pouch|printer|paper|paste|grease|compound|heatsink|cpu|gpu|cutout|water\s*heater|geyser|kettle|flask|bottle|mug|lunch\s*box|dishwash|dish\s*wash|rubber\s*gloves|silicone\s*gloves|latex|nitrile|cleaning\s*gloves|boxing|gym\s*gloves|gardening|surgical|cream|lotion|moisturizer|coat\s*hook|coat\s*hanger|coat\s*stand|lab\s*coat|life\s*jacket|book\s*jacket|cable\s*jacket)/i.test(title)) {
    return false;
  }
  return (
    /\b(?:hoodie|hoodies|jacket|jackets|sweater|sweaters|sweatshirt|sweatshirts|fleece|cardigan|cardigans|muffler|mufflers|beanie|beanies|lukhum|scarf|scarves|woolen|pullover|socks?|overcoat|windcheater|puffer|shawl|warm\s*inner|leg\s*warmer)\b/i.test(title) ||
    /\b(?:winter\s*coat|coats?)\b(?!ing|ed)/i.test(title) ||
    /\b(?:thermal\s*(?:wear|inner|top|bottom|set|pant|pyjama|shirt|vest|suit|legging)|(?:men|women|boys|girls|kids|unisex).*\bthermal\b)/i.test(title) ||
    /\bwinter\s*(?:wear|jacket|coat|cap|beanie|gloves|socks|hoodie|sweater|pullover|cardigan|muffler|scarf|shawl|thermal|inner|pant|trouser)\b/i.test(title) ||
    /\b(?:winter|woolen|wool|thermal|fleece|knitted|snow)\s*gloves\b/i.test(title) ||
    /\bwool(?:en)?\s*(?:sweater|cardigan|pullover|cap|beanie|socks|scarf|muffler|shawl|jacket|coat|gloves|kurti|top)\b/i.test(title)
  );
}

function getProductType(deal) {
  if (!deal) return 'general';
  const t = (deal.title || '').toLowerCase();
  const cat = (deal.category || '').toLowerCase();
  if (isMobilePhone(t)) return 'smartphones';
  if (/shoe|sneaker|derby|loafer|boot|footwear|sandal|flip\s*flop|clog|oxford|formal\s*shoe/i.test(t)) return 'footwear';
  if (/\bsocks?\b/i.test(t)) return 'socks';
  if (isActualWinterwear(t)) return 'winterwear';
  if (/\b(?:smart\s*pants?|formal\s*trousers?|chinos?|casual\s*trousers?|stretchable\s*pants?|formal\s*pants?|trousers?|linen\s*pants?|korean\s*pants?)\b/i.test(t)) return 'smart_pants';
  if (/handbag|tote|clutch|sling\s*bag|purse|earring|necklace|jewell?ery|pendant|bangle|bracelet|hair\s*clip|scrunchie|kurti|saree|dress/i.test(t)) return 'women_fashion';
  if (/shirt|t-shirt|pant|jeans|trouser|boxer|legging|trackpant/i.test(t)) return 'apparel';
  if (/\b(?:light|lights|led|strip|fairy|curtain\s*light|lamp|cove|christmas)\b/i.test(t)) return 'festive_lights';
  if (/\b(?:kettle|cooker|pan|knife|bottle|chopper|fryer|blender|toaster|mixer|heater|geyser|iron|vacuum)\b/i.test(t) || /dry\s*iron|steam\s*iron/i.test(t)) return 'kitchen_home';
  if (/earbud|earphone|headphone|airdope|basspod|neckband|tws|headset/i.test(t)) return 'audio_gadgets';
  if (/smart\s*watch|smartwatch|watch|fitness\s*band/i.test(t)) return 'smartwatches';
  if (/power\s*bank|charger|cable|adapter|keyboard|mouse|ssd|hard\s*drive/i.test(t)) return 'tech_accessories';
  if (/shampoo|serum|facewash|cream|perfume|deodorant|lotion|sunscreen|loofah|soap|grooming|lipstick|kajal|mascara|makeup/i.test(t)) return 'beauty_grooming';
  return cat === 'winterwear' && !isActualWinterwear(t) ? 'general' : cat || 'general';
}

function getMacroCategory(deal) {
  if (!deal) return 'general';
  const pType = getProductType(deal);
  const cat = (deal.category || '').toLowerCase();
  const t = (deal.title || '').toLowerCase();
  if (
    pType === 'winterwear' ||
    pType === 'socks' ||
    isActualWinterwear(t)
  ) {
    return 'winterwear';
  }
  if (
    pType === 'kitchen_home' ||
    cat === 'home_kitchen' ||
    /\b(?:kettle|cooker|pan|knife|bottle|flask|thermos|chopper|fryer|blender|toaster|mixer|heater|geyser|iron|vacuum|blanket|hot\s*water\s*bag|immersion\s*rod|lunch\s*box)\b/i.test(t)
  ) {
    return 'home_kitchen';
  }
  if (
    pType === 'beauty_grooming' ||
    cat === 'beauty' ||
    /lipstick|perfume|serum|sunscreen|lotion|cream|shampoo|skincare|facewash/i.test(t)
  ) {
    return 'beauty';
  }
  if (
    pType === 'smartphones' ||
    pType === 'audio_gadgets' ||
    pType === 'smartwatches' ||
    pType === 'tech_accessories' ||
    cat === 'gadgets' ||
    cat === 'electronics' ||
    /phone|earbud|headphone|charger|cable|power\s*bank|gadget|smartwatch|mouse|keyboard|ssd|mount|air\s*vent|bulb|led\s*bulb|trimmer|shaver|speaker|soundbar|usb|hub|router|camera|webcam|tripod|bluetooth|adapter|extension/i.test(t)
  ) {
    return 'tech_gadgets';
  }
  if (
    pType === 'smart_pants' ||
    pType === 'footwear' ||
    pType === 'women_fashion' ||
    pType === 'apparel' ||
    cat === 'shoes_fashion' ||
    /shoe|sneaker|loafer|oxford|derby|boot|sandal|shirt|pant|trouser|chino|jeans|dress|handbag|clutch|tote|purse/i.test(t)
  ) {
    return 'fashion_lifestyle';
  }
  return 'general';
}

function formatMessage(deal, dealUrl = `https://mizodeals.com/deals/${deal.id}`) {
  const savings = deal.originalPrice - deal.dealPrice;
  const savingsText = savings > 0 ? ` (Save ${formatINR(savings)})` : '';
  const isWinter = isActualWinterwear(deal.title || '');
  const isFestive = /\b(?:light|lights|led|strip|fairy|curtain\s*light|lamp|bulb|christmas|cove)\b/i.test(deal.title || '');

  let lootHeader = deal.isLootDeal || deal.discountPercent >= 50
    ? '*MAN TLAHNIAM NASA!*\n'
    : '*MAN TLAHNIAM!*\n';

  const isDecPeak = new Date().getMonth() === 11 && new Date().getDate() <= 23;
  const pType = getProductType(deal);
  const dMacro = getMacroCategory(deal);
  if (pType === 'smartphones') {
    lootHeader = '*📱 SMARTPHONE & 5G MOBILE LOOT!*\n';
  } else if (pType === 'kitchen_home') {
    lootHeader = '*🍳 CHOKA & IN CHHUNG MAMAWH!*\n';
  } else if (pType === 'socks') {
    lootHeader = '*🧦 MAWZA THA LEH LUM!*\n';
  } else if (/\b(?:beanie|lukhum|woolen\s*cap|winter\s*cap|muffler)\b/i.test(deal.title || '')) {
    lootHeader = '*🧢 LUKHUM LUM & MUFFLER!*\n';
  } else if (/\b(?:wool|woolen|sweater|cardigan|pullover)\b/i.test(deal.title || '')) {
    lootHeader = isDecPeak ? '*🧶 KRISMAS WOOL KAWR LUM & SWEATER!*\n' : '*🧶 WOOL KAWR LUM & SWEATER!*\n';
  } else if (/\b(?:blazer|formal\s*shirt|tailored|suit\s*coat|midi\s*dress|maxi\s*dress)\b/i.test(deal.title || '')) {
    lootHeader = isDecPeak ? '*🎄 KRISMAS & BIAK IN SMART WEAR!*\n' : '*👔 BIAK IN & SMART FORMAL WEAR!*\n';
  } else if (pType === 'winterwear' || isWinter) {
    lootHeader = isDecPeak ? '*🧥 KRISMAS JACKET & KAWR LUM THAR!*\n' : '*🧥 THLASIK INTHUAM LUMNA!*\n';
  } else if (pType === 'audio_gadgets' || pType === 'tech_accessories') {
    lootHeader = '*🎧 WIRELESS GADGETS & TECH DEALS!*\n';
  } else if (pType === 'beauty_grooming') {
    const isWomenSpecific = /women|woman|ladies|girl|lipstick|kajal|serum|sunscreen|lip\s*balm|skincare|handbag|tote|clutch|earring|necklace|dress|mascara|makeup|facial|lotion/i.test(deal.title || '') || deal.store === 'nykaa';
    lootHeader = isWomenSpecific ? '*✨ HMEICHHETÊ TAN BIK (BEAUTY & SKINCARE)!*\n' : '*✨ BEAUTY & GROOMING DEALS!*\n';
  } else if (pType === 'women_fashion') {
    lootHeader = isDecPeak ? '*🎄 HMEICHHE KRISMAS & BIAK IN DRESS!*\n' : '*✨ HMEICHHE DUHZAWNG / FASHION PICK!*\n';
  } else if (pType === 'smart_pants' || /\b(?:smart\s*pants?|formal\s*trousers?|chinos?|casual\s*trousers?|trousers?)\b/i.test(deal.title || '')) {
    lootHeader = isDecPeak ? '*👖 KRISMAS & BIAK IN SMART PANTS!*\n' : '*👖 MIPA SMART PANTS & TROUSERS DEALS!*\n';
  } else if (/shoe|sneaker|derby|loafer|boot|oxford|moccasin|reebok|puma|adidas|nike/i.test(deal.title || '')) {
    lootHeader = isDecPeak ? '*👟 KRISMAS SNEAKERS & BIAK IN PHEIKHAWK!*\n' : '*👟 PHEIKHAWK, SNEAKERS & SMART SHOES!*\n';
  }

  const isDecOrderWindow = new Date().getMonth() === 11 && new Date().getDate() <= 16;
  const xmasUrgencyLine =
    isDecOrderWindow && (dMacro === 'winterwear' || dMacro === 'fashion_lifestyle')
      ? '\n🎄 _Krismas hmaa thleng hman turin chah vat rawh!_\n'
      : '';

  const title = cleanTitle(deal.title);
  const cleanStore = (deal.store || 'amazon').toLowerCase().trim();
  const storeName = {
    flipkart: 'Flipkart',
    meesho: 'Meesho',
    myntra: 'Myntra',
    nykaa: 'Nykaa',
    ajio: 'Ajio',
    hm: 'H&M',
    amazon: 'Amazon.in'
  }[cleanStore] || (cleanStore === 'meesho' ? 'Meesho' : 'Amazon.in');

  return (
    `${lootHeader}` +
    `*${title}*\n\n` +
    `• Deal Price: *${formatINR(deal.dealPrice)}* ~${formatINR(deal.originalPrice)}~${savingsText}\n` +
    `• Discount: *${deal.discountPercent}% OFF*\n` +
    `• Store: ${storeName}\n` +
    `• Rating: ${deal.rating}/5 (${deal.ratingsCount.toLocaleString('en-IN')}+ reviews)\n` +
    `${deal.couponText ? `• Coupon: ${deal.couponText}\n` : ''}\n` +
    `👉 *Enna leh Leina (Deal Link):*\n${dealUrl}\n${xmasUrgencyLine}\n` +
    `📲 _Shared via Mizodeals VIP (mizodeals.com)_`
  );
}

async function postToFacebookPage(deal, caption, imageBuffer = null) {
  if (!FB_PAGE_ID || !FB_PAGE_ACCESS_TOKEN) return false;
  try {
    const fbCaption = caption.replace(/\*/g, '').replace(/~/g, '');
    const fbApiUrl = `https://graph.facebook.com/v19.0/${FB_PAGE_ID}/photos`;

    let res;
    if (imageBuffer) {
      const fd = new FormData();
      fd.append('source', new Blob([imageBuffer], { type: 'image/jpeg' }), 'deal.jpg');
      fd.append('caption', fbCaption);
      fd.append('access_token', FB_PAGE_ACCESS_TOKEN);

      res = await fetch(fbApiUrl, {
        method: 'POST',
        body: fd,
      });
    } else {
      let photoUrl = deal.imageUrl || '';
      res = await fetch(fbApiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: photoUrl,
          caption: fbCaption,
          access_token: FB_PAGE_ACCESS_TOKEN,
        }),
      });
    }

    const data = await res.json();
    if (data.id) {
      console.log(`📘 [Facebook Page] Posted deal: ${deal.title.slice(0, 30)} (Photo ID: ${data.id})`);
      return true;
    } else {
      console.error(`📘 [Facebook Page Error]:`, data.error?.message || data);
      return false;
    }
  } catch (err) {
    console.error(`Failed to post to Facebook Page:`, err.message);
    return false;
  }
}

const CHANNEL_JID = '120363414138647022@newsletter';
const OFFICIAL_GROUP_JID = '120363430926865877@g.us';
const YOUTH_ICON_GROUP_JID = '120363431041179198@g.us';
const GROUP_INVITE_CODE = 'KCBEUuKs3Dk4TsowNE34dj';
const FB_PAGE_ID = process.env.FB_PAGE_ID || '';
const FB_PAGE_ACCESS_TOKEN = process.env.FB_PAGE_ACCESS_TOKEN || '';
let lastFbPostTime = 0;
const FB_COOLDOWN_MS = 2.5 * 60 * 60 * 1000; // 2.5 hours minimum interval between FB posts
const FB_MIN_DISCOUNT = 60; // Only post high-discount deals (>= 60% OFF) to Facebook

function canPostToFacebook(deal) {
  if (!FB_PAGE_ID || !FB_PAGE_ACCESS_TOKEN) return { allowed: false, reason: 'No FB credentials' };

  // 1. High discount / Loot deal gate + December Visual Christmas Fashion Priority
  const isDecXmas = new Date().getMonth() === 11 && new Date().getDate() <= 25;
  const macro = getMacroCategory(deal);
  const minDisc = isDecXmas && (macro === 'winterwear' || macro === 'fashion_lifestyle') ? 50 : FB_MIN_DISCOUNT;
  if (isDecXmas && macro !== 'winterwear' && macro !== 'fashion_lifestyle') {
    return { allowed: false, reason: `December FB priority: reserving Facebook Page for Krismas fashion & footwear` };
  }
  const discount = deal.discountPercent || 0;
  if (discount < minDisc && !deal.isLootDeal) {
    return { allowed: false, reason: `Discount ${discount}% is below ${minDisc}% threshold` };
  }

  // 2. Active hours gate: 08:00 AM to 10:30 PM IST (Asia/Kolkata)
  const now = new Date();
  const istTimeStr = now.toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour12: false });
  const [hStr, mStr] = istTimeStr.split(':');
  const totalMins = parseInt(hStr, 10) * 60 + parseInt(mStr, 10);
  if (totalMins < 480 || totalMins > 1350) {
    return { allowed: false, reason: `Outside active hours (08:00 AM - 10:30 PM IST)` };
  }

  // 3. Cooldown gate: minimum 2.5 hours between Facebook posts
  const elapsed = Date.now() - lastFbPostTime;
  if (elapsed < FB_COOLDOWN_MS) {
    const minsLeft = Math.ceil((FB_COOLDOWN_MS - elapsed) / 60000);
    return { allowed: false, reason: `Cooldown active (${minsLeft} mins left)` };
  }

  return { allowed: true };
}
let targetGroupJids = [OFFICIAL_GROUP_JID, YOUTH_ICON_GROUP_JID];
let activeGroupJid = OFFICIAL_GROUP_JID;
let latestQrDataUrl = null;
let isConnected = false;
let activeSock = null;
let lastCheckTime = null;
let lastSuccessfulPostTime = 0;
const MIN_AUTO_POST_INTERVAL_MS = 30 * 60 * 1000; // Strictly minimum 30 minutes between automated deal posts
let isChecking = false;
let isStartingBot = false;
let reconnectTimer = null;
let autoPostInterval = null;

function cancelReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function triggerReconnect(delayMs = 3000) {
  if (reconnectTimer) return;
  isConnected = false;
  if (activeSock) {
    try {
      activeSock.ev.removeAllListeners();
      activeSock.ws?.close();
      activeSock.end(undefined);
    } catch (e) {}
    activeSock = null;
  }
  console.log(`🔄 Triggering bot reconnection in ${delayMs / 1000}s...`);
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    await startBot();
  }, delayMs);
}

function ensureAutoPostScheduler() {
  if (autoPostInterval) return;
  console.log('⏰ Auto-post timer scheduled: Checks every 2 minutes (strictly 30m cooldown enforced)');
  autoPostInterval = setInterval(async () => {
    if (!activeSock || !isConnected) {
      console.log('⏳ Auto-post timer: Bot not connected, attempting reconnect...');
      triggerReconnect(1000);
      return;
    }
    if (isChecking) {
      return;
    }
    isChecking = true;
    try {
      await checkAndPostDeals(activeSock, CHANNEL_JID);
    } catch (err) {
      console.error('Auto-post cycle error:', err.message);
    } finally {
      isChecking = false;
    }
  }, 2 * 60 * 1000);
}

// Background Auto-Scraper Scheduler: Quality-first 2-hour cycle (top 20 deals per run)
let autoScraperInterval = null;
let autoScraperSourceIndex = 0;
const AUTO_SCRAPE_CYCLE_SOURCES = ['winterwear', 'amazon', 'myntra', 'winterwear', 'nykaa', 'indiadesire'];

function ensureAutoScraperScheduler() {
  if (autoScraperInterval) return;
  console.log('⏰ Auto-scraper background timer scheduled: Harvests top 20 quality deals every 2 hours');
  autoScraperInterval = setInterval(async () => {
    try {
      const src = AUTO_SCRAPE_CYCLE_SOURCES[autoScraperSourceIndex % AUTO_SCRAPE_CYCLE_SOURCES.length];
      autoScraperSourceIndex++;
      const limit = 20;
      console.log(`🌾 [Auto-Scraper Quality Harvest] Running background sync for [${src.toUpperCase()}] (top ${limit})...`);
      const hRes = await fetch(`https://mizodeals.com/api/multi-scraper?autoPublish=true&source=${src}&limit=${limit}`, {
        signal: AbortSignal.timeout(60000),
      });
      const hData = await hRes.json();
      console.log(`🌾 [Auto-Scraper Quality Harvest] Finished: harvested ${hData.count || 0} deals (${hData.insertedCount || 0} new/updated in Cloud D1)`);
    } catch (e) {
      console.warn('🌾 [Auto-Scraper Quality Harvest] Notice:', e.message);
    }
  }, 2 * 60 * 60 * 1000);
}

// Keep Render Free Tier awake
const SELF_URL = process.env.RENDER_EXTERNAL_URL || 'https://mizodeals-whatsapp-bot.onrender.com';
setInterval(() => {
  fetch(SELF_URL).catch(() => {});
}, 8 * 60 * 1000);

// Automatically register current live server URL to Cloudflare D1 so frontend and API always know where the bot is
async function registerLiveUrlWithCloud() {
  try {
    if (SELF_URL) {
      await fetch('https://mizodeals.com/api/bot-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          files: {
            'bot_url.json': JSON.stringify({
              url: SELF_URL,
              updatedAt: Date.now(),
              updatedAtIso: new Date().toISOString(),
            }),
          },
        }),
      });
      console.log(`🌐 Live bot URL registered with Cloudflare D1: ${SELF_URL}`);
    }
  } catch (e) {
    console.warn('⚠️ Could not register live bot URL with Cloudflare D1:', e.message);
  }
}
setInterval(registerLiveUrlWithCloud, 60 * 60 * 1000); // Re-sync URL every hour

// Cloud Web Server for Render/Railway with live status, manual trigger, & Web QR Code
const PORT = process.env.PORT || 3000;
http
  .createServer(async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });

    if (req.url === '/restart') {
      console.log('🔄 Manual restart requested via /restart endpoint');
      if (activeSock) {
        try {
          activeSock.ev.removeAllListeners();
          activeSock.ws?.close();
          activeSock.end(undefined);
        } catch (e) {}
        activeSock = null;
      }
      setTimeout(() => process.exit(0), 1000);
      return res.end(`<!doctype html><html><body style="font-family:system-ui,sans-serif;text-align:center;padding:50px 20px;background:#FAF9F5;">
        <h2>🔄 Clean Rebooting WhatsApp Bot...</h2>
        <p>Container supervisor restarting with fresh memory. Please wait 6 seconds.</p>
        <script>setTimeout(() => { window.location.href = '/'; }, 6000);</script>
      </body></html>`);
    }

    if (req.url === '/reset') {
      console.log('⚠️ Manual session reset requested via /reset endpoint');
      try {
        if (fs.existsSync(AUTH_DIR)) fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      } catch (e) {}
      fetch('https://mizodeals.com/api/bot-auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reset: true }),
      }).catch(() => {});
      triggerReconnect(1000);
      return res.end(`<!doctype html><html><body style="font-family:system-ui,sans-serif;text-align:center;padding:50px 20px;background:#FAF9F5;">
        <h2>🔄 Resetting WhatsApp Bot Session...</h2>
        <p>Old credentials wiped. Generating fresh QR code...</p>
        <script>setTimeout(() => { window.location.href = '/'; }, 3000);</script>
      </body></html>`);
    }

    if (req.url === '/clear-posted' || req.url === '/reset-posted') {
      console.log('🧹 Clearing posted deals history cache...');
      try {
        fs.writeFileSync(POSTED_FILE, '[]', 'utf8');
        fetch('https://mizodeals.com/api/bot-auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ files: { 'posted_deals.json': '[]' } }),
        }).catch(() => {});
      } catch (e) {}
      return res.end(`<!doctype html><html><body style="font-family:system-ui,sans-serif;text-align:center;padding:50px 20px;background:#FAF9F5;">
        <h2>✅ History Cleared!</h2>
        <p>Triggering immediate post of top active loots...</p>
        <script>setTimeout(() => { window.location.href = '/post-now'; }, 1500);</script>
      </body></html>`);
    }

    if (req.url === '/clean-auth') {
      console.log('🧹 Purging stale session keys while keeping credentials...');
      try {
        if (fs.existsSync(AUTH_DIR)) {
          const files = fs.readdirSync(AUTH_DIR);
          for (const f of files) {
            if (f !== 'creds.json' && !f.startsWith('app-state-sync-key-')) {
              try { fs.unlinkSync(path.join(AUTH_DIR, f)); } catch (e) {}
            }
          }
        }
        await fetch('https://mizodeals.com/api/bot-auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ clean_sessions: true }),
        });
      } catch (e) {}
      setTimeout(() => process.exit(0), 1000);
      return res.end(`<!doctype html><html><body style="font-family:system-ui,sans-serif;text-align:center;padding:50px 20px;background:#FAF9F5;">
        <h2>✨ Stale Signal Session Keys Purged!</h2>
        <p>Login credentials preserved. Bot is restarting fresh and will auto-negotiate clean group encryption keys.</p>
        <script>setTimeout(() => { window.location.href = '/'; }, 6000);</script>
      </body></html>`);
    }

    if (req.url === '/groups') {
      if (!activeSock) return res.end(JSON.stringify({ error: 'No active socket' }));
      try {
        const participatingGroups = await activeSock.groupFetchAllParticipating();
        const list = Object.entries(participatingGroups).map(([jid, g]) => {
          const cleanJid = jid.includes('@') ? jid : `${jid}@g.us`;
          const isOfficial = cleanJid === OFFICIAL_GROUP_JID || cleanJid === YOUTH_ICON_GROUP_JID;
          const isMizodeals = /mizodeal|mizo\s*deal/i.test(g.subject || '');
          const isYouthIcon = /youth\s*icon|otb\s*group/i.test(g.subject || '');
          const isAuthorized = isOfficial || isMizodeals || isYouthIcon;
          return {
            subject: g.subject,
            id: cleanJid,
            isAuthorized,
            status: isAuthorized ? '✅ AUTHORIZED (Mizodeals Target)' : '🛡️ BLOCKED (Safety Shield Active - Unrelated Group)',
            participants: g.participants?.length || 0,
          };
        });
        return res.end(JSON.stringify({ total: list.length, targetGroupJids, groups: list }, null, 2));
      } catch (err) {
        return res.end(JSON.stringify({ error: err.message }));
      }
    }

    if (req.url === '/group-status') {
      if (!activeSock) return res.end(JSON.stringify({ error: 'No active socket' }));
      try {
        const results = [];
        for (const target of targetGroupJids) {
          try {
            const metadata = await activeSock.groupMetadata(target);
            const botUser = activeSock.user;
            const botParticipant = metadata.participants.find(
              (p) => p.id.split(':')[0] === botUser?.id?.split(':')[0]
            );
            results.push({
              groupSubject: metadata.subject,
              groupId: metadata.id,
              announce: metadata.announce,
              restrict: metadata.restrict,
              botUserId: botUser?.id,
              botIsAdmin: !!botParticipant?.admin,
              botRole: botParticipant?.admin || 'regular member',
              participantsCount: metadata.participants.length,
            });
          } catch (mErr) {
            results.push({ groupId: target, error: mErr.message });
          }
        }
        return res.end(
          JSON.stringify(
            {
              authorizedTargetsCount: targetGroupJids.length,
              targetGroupJids,
              groups: results,
            },
            null,
            2
          )
        );
      } catch (err) {
        return res.end(JSON.stringify({ error: err.message }));
      }
    }

    if (req.url === '/send-test-group') {
      if (!activeSock) return res.end(JSON.stringify({ error: 'No active socket' }));
      try {
        const sent = [];
        for (const target of targetGroupJids) {
          const msgRes = await activeSock.sendMessage(target, {
            text: `🤖 Mizodeals Bot Diagnostic Test (${new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' })})`,
          });
          sent.push({ target, id: msgRes?.key?.id });
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        return res.end(JSON.stringify({ success: true, targets: targetGroupJids, sent }, null, 2));
      } catch (err) {
        return res.end(JSON.stringify({ success: false, error: err.message }));
      }
    }

    const requestUrl = new URL(req.url || '/', 'http://localhost');

    if (requestUrl.pathname === '/post-asin') {
      const asinToPost = requestUrl.searchParams.get('asin');
      if (!asinToPost) {
        return res.end(JSON.stringify({ error: 'Missing asin query parameter' }));
      }
      const cleanAsin = asinToPost.trim().toUpperCase();
      if (!PRIORITY_ASINS.includes(cleanAsin)) {
        PRIORITY_ASINS.unshift(cleanAsin);
      }
      console.log(`🎯 Immediate manual broadcast requested for ASIN: ${cleanAsin}`);
      if (isConnected && activeSock) {
        checkAndPostDeals(activeSock, CHANNEL_JID, true).catch((e) => console.error('Immediate post error:', e.message));
        return res.end(JSON.stringify({ success: true, asin: cleanAsin, message: `Broadcasting ${cleanAsin} immediately to WhatsApp Channel and Group...` }, null, 2));
      } else {
        return res.end(JSON.stringify({ success: false, message: 'Bot not connected to WhatsApp yet' }));
      }
    }

    if (req.url === '/post-now' || req.url === '/trigger') {
      if (!isConnected || !activeSock) {
        return res.end(`<!doctype html><html><body style="font-family:system-ui,sans-serif;text-align:center;padding:40px;background:#FAF9F5;">
          <h2>⚠️ Bot is not connected yet!</h2>
          <p>Please wait for WhatsApp connection or scan QR code.</p>
          <p><a href="/" style="display:inline-block;padding:8px 16px;background:#ea580c;color:white;border-radius:8px;text-decoration:none;">Go Back</a></p>
        </body></html>`);
      }
      if (isChecking) {
        return res.end(`<!doctype html><html><body style="font-family:system-ui,sans-serif;text-align:center;padding:40px;background:#FAF9F5;">
          <h2>⏳ Post check already running...</h2>
          <p>A deal check is currently underway. Please wait a moment.</p>
          <p><a href="/" style="display:inline-block;padding:8px 16px;background:#ea580c;color:white;border-radius:8px;text-decoration:none;">Go Back</a></p>
        </body></html>`);
      }
      isChecking = true;
      try {
        await checkAndPostDeals(activeSock, CHANNEL_JID, true);
      } catch (err) {
        console.error('Manual trigger error:', err.message);
      } finally {
        isChecking = false;
      }

      return res.end(`<!doctype html><html><body style="font-family:system-ui,sans-serif;text-align:center;padding:40px 20px;background:#FAF9F5;color:#1c1917;">
        <h2>⚡ Deal Posting Cycle Finished!</h2>
        <p>Check the live log below or look at the WhatsApp Channel:</p>
        <div style="max-width:600px;margin:20px auto;text-align:left;background:#0f172a;color:#f8fafc;padding:16px;border-radius:14px;font-family:monospace;font-size:12px;white-space:pre-wrap;max-height:300px;overflow-y:auto;">
${recentLogs.slice(-15).join('\n')}
        </div>
        <p><a href="/" style="display:inline-block;padding:10px 20px;background:#ea580c;color:white;border-radius:10px;text-decoration:none;font-weight:600;">Return to Dashboard</a></p>
      </body></html>`);
    }

    if (isConnected) {
      const postedCount = getPostedRecords().length;
      res.end(`<!doctype html>
<html>
  <head><title>Mizodeals Bot — 24/7 Cloud Active</title><meta name="viewport" content="width=device-width,initial-scale=1"></head>
  <body style="font-family:system-ui,sans-serif;text-align:center;padding:40px 20px;background:#FAF9F5;color:#1c1917;">
    <div style="max-width:540px;margin:auto;background:white;padding:30px;border-radius:24px;border:1px solid #EAE6DF;box-shadow:0 10px 25px -5px rgba(0,0,0,0.05);">
      <div style="font-size:42px;margin-bottom:12px;">✅</div>
      <h2 style="color:#16a34a;margin:0 0 10px 0;">Mizodeals Bot Is Running 24/7!</h2>
      <p style="font-size:13px;color:#78716c;">Connected to Official Channel:<br><code style="background:#f5f5f4;padding:4px 8px;border-radius:6px;">120363414138647022@newsletter</code></p>
      
      <div style="margin:20px 0;padding:14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:16px;text-align:left;font-size:13px;color:#334155;line-height:1.6;">
        <div>🚀 <b>Bot Build:</b> <span style="background:#dcfce7;color:#15803d;padding:2px 8px;border-radius:6px;font-weight:600;">v4.1-winter-no-summerwear</span></div>
        <div>⏰ <b>Last Post Check:</b> ${lastCheckTime ? lastCheckTime.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' }) : 'In Progress...'}</div>
        <div>⏳ <b>Next Auto Post:</b> ${lastSuccessfulPostTime ? new Date(lastSuccessfulPostTime + MIN_AUTO_POST_INTERVAL_MS).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' }) : 'Every 30 minutes'}</div>
        <div>📦 <b>Total Deals Sent:</b> ${postedCount}</div>
        <div>🔄 <b>Auto Frequency:</b> Strictly every 30 minutes (Anti-Spam)</div>
        <div>👥 <b>Mizodeals Groups:</b> <span style="background:#e0e7ff;color:#3730a3;padding:2px 8px;border-radius:6px;font-weight:600;">${targetGroupJids.length} Authorized Target(s)</span> <a href="/groups" style="font-size:11px;color:#2563eb;margin-left:6px;text-decoration:underline;" target="_blank">View Groups List</a></div>
        <div>📘 <b>Facebook Page:</b> ${FB_PAGE_ID && FB_PAGE_ACCESS_TOKEN ? '<span style="background:#dbeafe;color:#1e40af;padding:2px 8px;border-radius:6px;font-weight:600;">Active (Smart Anti-Spam: 60%+ Loot Only, 2.5h Cooldown)</span>' : '<span style="background:#f1f5f9;color:#64748b;padding:2px 8px;border-radius:6px;">Waiting for credentials</span>'}</div>
      </div>

      <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">
        <a href="/post-now" style="display:inline-block;padding:12px 20px;background:#ea580c;color:white;border-radius:12px;text-decoration:none;font-weight:bold;font-size:14px;box-shadow:0 4px 12px rgba(234,88,12,0.25);">⚡ Post Deals Now</a>
        <a href="/clean-auth" style="display:inline-block;padding:12px 20px;background:#0284c7;color:white;border-radius:12px;text-decoration:none;font-weight:bold;font-size:14px;">✨ Clean Stale Keys</a>
        <a href="/restart" style="display:inline-block;padding:12px 20px;background:#475569;color:white;border-radius:12px;text-decoration:none;font-weight:bold;font-size:14px;">🔄 Reconnect Bot</a>
      </div>
      <p style="font-size:11px;color:#a8a29e;margin-top:10px;">Runs automatically every 30 mins. Click above to trigger an immediate check or reconnect.</p>

      <div style="margin-top:24px;text-align:left;background:#0f172a;color:#f8fafc;padding:16px;border-radius:14px;font-family:monospace;font-size:11px;max-height:260px;overflow-y:auto;white-space:pre-wrap;border:1px solid #334155;">
<b style="color:#38bdf8;">📋 Live Bot Activity Log:</b><br><br>
${recentLogs.length > 0 ? recentLogs.join('\n') : 'Waiting for next activity...'}
      </div>
    </div>
  </body>
</html>`);
    } else if (latestQrDataUrl) {
      res.end(`<!doctype html>
<html>
  <head><title>Scan QR Code — Mizodeals Bot</title><meta name="viewport" content="width=device-width,initial-scale=1"></head>
  <body style="font-family:system-ui,sans-serif;text-align:center;padding:40px 20px;background:#FAF9F5;color:#1c1917;">
    <div style="max-width:440px;margin:auto;background:white;padding:30px;border-radius:24px;border:1px solid #EAE6DF;box-shadow:0 10px 25px -5px rgba(0,0,0,0.05);">
      <h2 style="margin:0 0 8px 0;color:#ea580c;">📲 Scan QR Code</h2>
      <p style="font-size:13px;color:#78716c;margin:0 0 20px 0;">Open WhatsApp &gt; Settings/Menu &gt; <b>Linked Devices &gt; Link a Device</b></p>
      <img src="${latestQrDataUrl}" style="width:240px;height:240px;border:4px solid #ea580c;border-radius:16px;padding:6px;background:white;" alt="WhatsApp QR Code" />
      <p style="font-size:11px;color:#a8a29e;margin-top:16px;">This page will automatically refresh once connected.</p>
      <script>setTimeout(() => location.reload(), 4000);</script>
    </div>
  </body>
</html>`);
    } else {
      res.end(`<!doctype html>
<html>
  <head><title>Mizodeals Bot Starting</title><meta name="viewport" content="width=device-width,initial-scale=1"></head>
  <body style="font-family:system-ui,sans-serif;text-align:center;padding:40px 20px;background:#FAF9F5;color:#1c1917;">
    <div style="max-width:540px;margin:auto;background:white;padding:30px;border-radius:24px;border:1px solid #EAE6DF;box-shadow:0 10px 25px -5px rgba(0,0,0,0.05);">
      <div style="font-size:36px;margin-bottom:8px;">⏳</div>
      <h3 style="margin:0 0 10px 0;">Mizodeals Bot Starting Up...</h3>
      <p style="font-size:13px;color:#78716c;">Connecting to WhatsApp network, please wait a moment...</p>

      <div style="margin:20px 0;text-align:left;background:#0f172a;color:#f8fafc;padding:14px;border-radius:12px;font-family:monospace;font-size:11px;max-height:220px;overflow-y:auto;white-space:pre-wrap;">
<b style="color:#38bdf8;">📋 Live Bot Activity Log:</b><br><br>
${recentLogs.length > 0 ? recentLogs.join('\n') : 'Initializing bot...'}
      </div>

      <div style="display:flex;gap:10px;justify-content:center;margin-top:15px;">
        <a href="/restart" style="display:inline-block;padding:10px 16px;background:#475569;color:white;border-radius:10px;text-decoration:none;font-size:13px;font-weight:600;">🔄 Reconnect</a>
        <a href="/reset" style="display:inline-block;padding:10px 16px;background:#ea580c;color:white;border-radius:10px;text-decoration:none;font-size:13px;font-weight:600;">⚠️ Reset & New QR</a>
      </div>
      <script>setTimeout(() => location.reload(), 4000);</script>
    </div>
  </body>
</html>`);
    }
  })
  .listen(PORT, '0.0.0.0', () => {
    console.log(`🌐 Web status server listening on port ${PORT}`);
    registerLiveUrlWithCloud().catch(() => {});
  });

async function startBot() {
  if (isStartingBot) {
    console.log('⏳ startBot() already in progress, skipping duplicate launch.');
    return;
  }
  isStartingBot = true;
  cancelReconnectTimer();
  try {
    let sessionRestoredFromD1 = false;
    // 1. Auto-restore session from Cloudflare D1 if local auth_info is missing
    const credsPath = path.join(AUTH_DIR, 'creds.json');
    if (!fs.existsSync(credsPath)) {
      console.log('📦 Local credentials missing. Restoring session from Cloudflare D1...');
      try {
        const authRes = await fetch('https://mizodeals.com/api/bot-auth', { signal: AbortSignal.timeout(15000) });
        if (authRes.ok) {
          const authData = await authRes.json();
          if (authData.success && authData.files) {
            if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });
            let restoredCount = 0;
            for (const [fname, content] of Object.entries(authData.files)) {
              if (fname === 'posted_deals.json') {
                fs.writeFileSync(POSTED_FILE, content, 'utf8');
              } else if (fname === 'creds.json' || fname.startsWith('app-state-sync-key-')) {
                fs.writeFileSync(path.join(AUTH_DIR, fname), content, 'utf8');
                restoredCount++;
              }
            }
            console.log(`✅ Restored ${restoredCount} essential auth session files from Cloudflare D1!`);
            sessionRestoredFromD1 = true;
          }
        }
      } catch (d1Err) {
        console.warn('⚠️ Cloudflare D1 session restore notice:', d1Err.message);
      }
    }

    // 2. Ensure posted_deals.json is restored even if credentials already existed
    await restorePostedDealsFromCloud();

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    let waVersion = [2, 3000, 1056643362];
    try {
      const liveWa = await fetchLatestWaWebVersion();
      if (Array.isArray(liveWa?.version) && liveWa.version.length === 3 && liveWa.version[2] >= 1056643362) {
        waVersion = liveWa.version;
      }
      console.log(`📡 Using Live WhatsApp Web version: ${JSON.stringify(waVersion)}`);
    } catch (vErr) {
      console.warn('⚠️ Could not fetch live WA version, using verified fallback:', JSON.stringify(waVersion));
    }

    const sock = makeWASocket({
      version: waVersion,
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      keepAliveIntervalMs: 25_000,
      connectTimeoutMs: 60_000,
      defaultQueryTimeoutMs: 60_000,
      retryRequestDelayMs: 500,
      maxMsgRetryCount: 5,
    });

    const syncCredsToCloud = async () => {
      saveCreds();
      try {
        const credsFile = path.join(AUTH_DIR, 'creds.json');
        if (fs.existsSync(credsFile)) {
          const credsContent = fs.readFileSync(credsFile, 'utf8');
          fetch('https://mizodeals.com/api/bot-auth', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ files: { 'creds.json': credsContent } }),
          }).catch(() => {});
        }
      } catch (e) {}
    };

    const syncAllAuthToCloud = async () => {
      try {
        if (!fs.existsSync(AUTH_DIR)) return;
        const files = fs.readdirSync(AUTH_DIR);
        // Only back up essentials: creds and app-state-sync keys; avoid ephemeral lid/pre-key bloat
        const essentialFiles = files.filter(
          (f) => f === 'creds.json' || f.startsWith('app-state-sync-key-')
        );
        console.log(`☁️ Syncing ${essentialFiles.length} essential auth files to Cloudflare D1...`);
        const fileMap = {};
        for (const f of essentialFiles) {
          fileMap[f] = fs.readFileSync(path.join(AUTH_DIR, f), 'utf8');
        }
        await fetch('https://mizodeals.com/api/bot-auth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ files: fileMap }),
        });
        console.log(`✅ Essential auth securely backed up to Cloudflare D1!`);
      } catch (e) {
        console.warn('⚠️ Cloud sync notice:', e.message);
      }
    };

    sock.ev.on('creds.update', syncCredsToCloud);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        console.log('\n======================================================');
        console.log('📲 I PHONE WHATSAPP-IN HE QR CODE HI SCAN RAWH LE:');
        console.log('   (WhatsApp > Settings/Menu > Linked Devices > Link a Device)');
        console.log('======================================================\n');
        qrcode.generate(qr, { small: true });
        try {
          latestQrDataUrl = await QRCode.toDataURL(qr);
        } catch (e) {}
        isConnected = false;
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const errMsg = lastDisconnect?.error?.message || '';
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;

        // Thoroughly dismantle closed socket
        try {
          sock.ev.removeAllListeners();
          sock.ws?.close();
          sock.end(undefined);
        } catch (e) {}

        // Ignore stale socket close if a newer socket is already active
        if (activeSock && activeSock !== sock) {
          console.log(`ℹ️ Ignored close event from stale socket (statusCode: ${statusCode}). Active socket remains connected.`);
          return;
        }
        isConnected = false;
        activeSock = null;
        console.log(`Connection closed (statusCode: ${statusCode}${errMsg ? ` - ${errMsg}` : ''}). Logged out: ${isLoggedOut}`);

        if (isLoggedOut) {
          console.warn('⚠️ WhatsApp session logged out / expired (401). Purging stale auth for fresh QR...');
          try {
            if (fs.existsSync(AUTH_DIR)) fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          } catch (e) {}
          fetch('https://mizodeals.com/api/bot-auth', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ reset: true }),
          }).catch(() => {});
          triggerReconnect(1500);
        } else if (statusCode === 440) {
          console.warn('⚠️ Connection replaced (440). Backing off 20s to break collision loop...');
          triggerReconnect(20000);
        } else {
          triggerReconnect(4000);
        }
      } else if (connection === 'open') {
        cancelReconnectTimer();
        isConnected = true;
        activeSock = sock;
        latestQrDataUrl = null;
        console.log('\n======================================================');
        console.log('✅ WHATSAPP BOT CONNECTED HLAWHTLING TAKIN!');
        console.log(`📢 Official Channel Connected: ${CHANNEL_JID}`);

        // Automatically resolve Target Group JID(s) with STRICT Whitelist Shield
        try {
          const participatingGroups = await sock.groupFetchAllParticipating();
          const authorized = [];
          for (const [jid, group] of Object.entries(participatingGroups)) {
            const cleanJid = jid.includes('@') ? jid : `${jid}@g.us`;
            const subject = group.subject || '';
            const isOfficial = cleanJid === OFFICIAL_GROUP_JID || cleanJid === YOUTH_ICON_GROUP_JID;
            const isMizodeals = /mizodeal|mizo\s*deal/i.test(subject);
            const isYouthIcon = /youth\s*icon|otb\s*group/i.test(subject);

            if (isOfficial || isMizodeals || isYouthIcon) {
              console.log(`🎯 [Authorized Group] Enrolled "${subject}" (${cleanJid}) for automated deal broadcasts`);
              authorized.push(cleanJid);
            } else {
              console.log(`🛡️ [Safety Shield] Blocked non-Mizodeals group: "${subject}" (${cleanJid}) - Deals will NEVER be posted here!`);
            }
          }

          if (authorized.length > 0) {
            targetGroupJids = [...new Set(authorized)];
          } else {
            targetGroupJids = [OFFICIAL_GROUP_JID];
          }
          activeGroupJid = targetGroupJids[0];
          console.log(`🎯 Active Mizodeals Deal Broadcast Groups (${targetGroupJids.length}): ${targetGroupJids.join(', ')}`);
        } catch (gErr) {
          targetGroupJids = [OFFICIAL_GROUP_JID];
          activeGroupJid = OFFICIAL_GROUP_JID;
          console.warn('⚠️ Group resolution note, using default group:', activeGroupJid);
        }

        console.log('======================================================\n');

        if (!sessionRestoredFromD1 && !hasSyncedAllAuth) {
          hasSyncedAllAuth = true;
          syncAllAuthToCloud().catch(() => {});
        }
        ensureAutoPostScheduler();
        ensureAutoScraperScheduler();

        setTimeout(async () => {
          if (!isChecking && activeSock) {
            isChecking = true;
            try {
              await checkAndPostDeals(activeSock, CHANNEL_JID, false);
            } finally {
              isChecking = false;
            }
          }
        }, 3000);
      }
    });
  } catch (err) {
    console.error('Fatal error starting WhatsApp bot:', err.message);
    triggerReconnect(5000);
  } finally {
    isStartingBot = false;
  }
}

async function checkAndPostDeals(sock, channelJid, isManual = false) {
  if (!sock || !channelJid) return;
  lastCheckTime = new Date();

  // Rate Limiting Cooldown: strictly enforce minimum 30 minutes between automated deal posts
  const now = Date.now();
  if (!isManual && lastSuccessfulPostTime > 0 && now - lastSuccessfulPostTime < MIN_AUTO_POST_INTERVAL_MS) {
    const minsLeft = Math.ceil((MIN_AUTO_POST_INTERVAL_MS - (now - lastSuccessfulPostTime)) / 60000);
    if (minsLeft % 5 === 0 || now - lastSuccessfulPostTime < 130000) {
      console.log(`⏳ [Cooldown Active] Last deal post was only ${Math.round((now - lastSuccessfulPostTime) / 60000)}m ago. Next automated post eligible in ${minsLeft}m.`);
    }
    return;
  }

  // Ensure target groups are resolved with guaranteed fallback
  if (!targetGroupJids || targetGroupJids.length === 0) {
    targetGroupJids = [OFFICIAL_GROUP_JID];
  }
  activeGroupJid = targetGroupJids[0];

  const currentSource = SCRAPER_SOURCES[currentSourceIndex % SCRAPER_SOURCES.length];
  currentSourceIndex++;

  console.log(`\n======================================================`);
  console.log(`[${new Date().toLocaleTimeString()}] 🔄 DEAL POSTING CYCLE: [Source rotation: ${currentSource.toUpperCase()}]`);
  console.log(`======================================================`);

  // Step 1: Fetch live deals from database with safe fallback
  console.log(`[${new Date().toLocaleTimeString()}] Checking live unposted loot deals in catalog...`);

  try {
    const fetchFeed = async (query) => {
      try {
        const r = await fetch(`https://mizodeals.com/api/deals?${query}`, { signal: AbortSignal.timeout(10000) });
        if (r.ok) return await r.json();
      } catch {}
      try {
        const r2 = await fetch(`https://mizodeals.pages.dev/api/deals?${query}`, { signal: AbortSignal.timeout(10000) });
        if (r2.ok) return await r2.json();
      } catch {}
      return null;
    };

    const [generalData, winterData, fashionData] = await Promise.all([
      fetchFeed('status=active&limit=300'),
      fetchFeed('status=active&category=winterwear&limit=200'),
      fetchFeed('status=active&category=shoes_fashion&limit=200'),
    ]);

    const mergedMap = new Map();
    for (const feed of [winterData, fashionData, generalData]) {
      if (feed && feed.success && Array.isArray(feed.deals)) {
        for (const d of feed.deals) {
          if (d && d.id && !mergedMap.has(d.id)) {
            mergedMap.set(d.id, d);
          }
        }
      }
    }

    const data = { success: mergedMap.size > 0, deals: Array.from(mergedMap.values()) };
    if (!data.success || data.deals.length === 0) {
      console.error('Deals API returned 0 deals across all feeds.');
      return;
    }

    const lookup = getPostedLookup();

    const isEligibleDeal = (d) => {
      // Strictly prevent double-posting any deal already recorded in history
      if (isDealAlreadyPosted(d, lookup)) return false;
      const isPriority = d.asin && PRIORITY_ASINS.includes(d.asin.toUpperCase());
      // Strictly reject any expired or inactive deals
      if (d.status && d.status !== 'active') return false;
      if (d.isExpired) return false;
      if (!d.asin || d.asin.startsWith('DM')) return false;
      if ((!d.store || d.store === 'amazon') && !/^[A-Z0-9]{10}$/i.test(d.asin)) return false;
      if (d.affiliateUrl && (d.affiliateUrl.includes('/s?k=') || d.affiliateUrl.includes('/deal/'))) return false;
      if (!d.imageUrl || !d.imageUrl.startsWith('http') || d.imageUrl.length < 15) return false;
      if (d.imageUrl.includes('unsplash.com') || d.imageUrl.includes('photo-1523275335684-37898b6baf30')) return false;

      // WhatsApp Auto-post Rule: Exclude mobile phones from automated bot posting
      // (The admin manually shares top smartphone loot deals directly to WhatsApp).
      if (isMobilePhone(d.title || '') && !isPriority) {
        return false;
      }

      // Price Sweet Spot Gate: Mizoram WhatsApp shoppers convert primarily between ₹100 and ₹3,500.
      // Filter out heavy deliberate purchases (> ₹4,500 like ACs, refrigerators, large TVs)
      // and micro items (< ₹80) unless explicitly whitelisted in PRIORITY_ASINS.
      if (!isPriority) {
        if (d.dealPrice > 4500) return false;
        if (d.dealPrice < 80) return false;
      }

      // Strictly exclude phone back covers, watch bezel/cases, mobile cases, and tempered glass screen protectors
      // (Model-specific, low conversion, clutter/spam for customers)
      if (/(?:back\s*cover|mobile\s*cover|phone\s*cover|phone\s*case|bumper\s*case|magnetic\s*case|silicone\s*cover|tpu\s*case|flip\s*cover|shockproof\s*case|armor\s*case|magsafe\s*case|clear\s*case|leather\s*case|watch\s*case|bezel\s*ring|watch\s*cover|tempered\s*glass|screen\s*protector|camera\s*lens\s*protector|cases?\s*(?:&|and)\s*covers?|\bcase\s*for\s+(?:iphone|oneplus|samsung|redmi|realme|vivo|oppo|poco|xiaomi|ipad|galaxy\s*watch|apple\s*watch)|\bcover\s*for\s+(?:iphone|oneplus|samsung|redmi|realme|vivo|oppo|poco|xiaomi|ipad|galaxy\s*watch|apple\s*watch))/i.test(d.title || '')) {
        return false;
      }

      // Strictly exclude bulky furniture and heavy freight items (Low demand, exorbitant delivery fee in Mizoram)
      if (/\b(?:sofa|couch|mattress|wardrobe|almirah|recliner|dining\s*table|office\s*chair|gaming\s*chair|bookshelf|bookcase|dressing\s*table|tv\s*unit|tv\s*cabinet|bed\s*(?:king|queen|single|double)|heavy\s*cabinet)\b/i.test(d.title || '') || d.category === 'furniture') {
        return false;
      }

      // Strictly exclude heavy home appliances (massive delivery friction, high freight damage)
      if (/\b(?:washing\s*machine|refrigerator|fridge|split\s*ac|air\s*conditioner|window\s*ac|dishwasher|storage\s*water\s*heater|kitchen\s*chimney)\b/i.test(d.title || '')) {
        return false;
      }

      // Strictly exclude oversized or high-breakage items / vehicle tyres
      if (/\b(?:full\s*length\s*mirror|oversized\s*mirror|car\s*tyre|car\s*tire|bike\s*tyre|alloy\s*wheel)\b/i.test(d.title || '')) {
        return false;
      }

      // Strictly exclude religious idols, murtis, statues, puja/pooja items, and deity figurines (Christian audience in Mizoram)
      if (
        /\b(?:idol|idols|murti|murtis|puja|pooja|mandir|temple\s*idol|havan|aarti|diya|diyas|shankh|rudraksha|yantra|dhoop|agarbatti|incense\s*stick|pooja\s*thali|puja\s*thali|shivling|lingam)\b/i.test(d.title || '') ||
        /\b(?:ganesh|ganesha|ganpati|shiva|shiv|shivaay|adiyogi|mahadev|krishna|radha|hanuman|saraswati|lakshmi|laxmi|durga|kali|vishnu|balaji|tirupati|sai\s*baba|ram\s*lalla|shree\s*ram\s*idol|buddha)\b/i.test(d.title || '') ||
        /\b(?:god\s*idol|goddess\s*idol|religious\s*statue|spiritual\s*statue|brass\s*idol|polyresin\s*idol|deity\s*statue)\b/i.test(d.title || '')
      ) {
        return false;
      }

      // Strictly exclude Sarees & Desi/Indian ethnic wear (low demand in Mizoram)
      if (/\b(?:saree|sarees|sari|saris|kurta|kurtas|kurti|kurtis|salwar|churidar|churidaar|anarkali|lehenga|lahenga|ghagra|dupatta|patiala|sharara|gharara|dhoti|sherwani|bandhgala|nehru\s*jacket|ethnic\s*(?:wear|set|dress|dresses|motifs|top|kurta|suit|leather)|banarasi|kanjivaram|paithani|petticoat|blouse\s*piece|saree\s*pin|palazzo\s*set)\b/i.test(d.title || '')) {
        return false;
      }

      // Strictly exclude Summer Wear during cold season (Nov-Feb in Mizoram)
      const currentMonthFilter = new Date().getMonth();
      if ([10, 11, 0, 1].includes(currentMonthFilter) && isSummerWear(d.title || '')) {
        return false;
      }

      const isGadget = d.category === 'gadgets' || d.category === 'electronics';
      if (isGadget) {
        // Gadgets sweet spot: 30% to 75% discount
        return (d.discountPercent >= 30 && d.discountPercent <= 75) || d.isLootDeal;
      }

      // Pillar 2: Kitchen Utilities & Daily Home Essentials
      if (d.category === 'home_kitchen' || /kettle|bottle|flask|knife|cooker|pan|chopper|grinder|organizer|rack|dispenser/i.test(d.title || '')) {
        return d.discountPercent >= 30 || d.isLootDeal;
      }

      // Pillar 3: Personal Grooming & Beauty
      if (d.category === 'beauty' || /perfume|serum|sunscreen|facewash|cream|lotion|shampoo|trimmer|shaver|hair\s*dryer/i.test(d.title || '')) {
        return d.discountPercent >= 20 || d.isLootDeal;
      }

      // Seasonal winterwear & warm accessories (Nov to Feb in Mizoram): Lukhum lum, mufflers, hoodies, jackets, gloves at 30%+ discount
      const currentMonth = new Date().getMonth(); // 10 = Nov, 11 = Dec, 0 = Jan, 1 = Feb
      if ([10, 11, 0, 1].includes(currentMonth) && /\b(?:hoodie|jacket|sweater|sweatshirt|fleece|winter|thermal|cardigan|muffler|beanie|lukhum|gloves|scarf|woolen|overcoat|coats?)\b(?!ing|ed)/i.test(d.title || '')) {
        return d.discountPercent >= 30 || d.isLootDeal;
      }

      // Other categories: Solid high discounts (40%+ or marked loot)
      return d.isLootDeal || d.discountPercent >= 40;
    };

    const candidates = data.deals.filter(isEligibleDeal);

    // If catalog is dry, harvest immediately so the cycle never stalls
    if (candidates.length === 0) {
      console.log(`🌾 Catalog dry (0 unposted candidates). Triggering instant harvest from ${currentSource}...`);
      try {
        const harvestLimit = currentSource === 'indiadesire' ? 60 : currentSource === 'amazon' ? 50 : currentSource === 'myntra' ? 40 : 35;
        const hRes = await fetch(`https://mizodeals.com/api/multi-scraper?autoPublish=true&source=${currentSource}&limit=${harvestLimit}`, { signal: AbortSignal.timeout(45000) });
        const hData = await hRes.json();
        console.log(`🌾 Harvested ${hData.count || 0} deals (${hData.insertedCount || 0} new). Re-fetching catalog...`);
        const refetchRes = await fetch('https://mizodeals.com/api/deals?status=active&limit=500', { signal: AbortSignal.timeout(10000) });
        const refetchData = await refetchRes.json();
        if (refetchData.success && Array.isArray(refetchData.deals)) {
          candidates.push(...refetchData.deals.filter(isEligibleDeal));
        }
      } catch (hErr) {
        console.warn('🌾 Instant harvest notice:', hErr.message);
      }
    }

    // Fallback recycling: If candidates is still 0 after instant harvest,
    // recycle valid high-value deals posted > 24 hours ago so the bot never halts
    if (candidates.length === 0 && Array.isArray(data.deals) && data.deals.length > 0) {
      console.log('🔄 Candidates still 0. Recycling valid deals posted > 24 hours ago...');
      const cutoff24h = Date.now() - 24 * 60 * 60 * 1000;
      const recentLookupRecords = getPostedRecords();
      const recent24hSet = new Set();
      for (const r of recentLookupRecords) {
        if (typeof r === 'object' && r.postedAt && r.postedAt > cutoff24h) {
          if (r.id) recent24hSet.add(r.id);
          if (r.asin) recent24hSet.add(r.asin.toUpperCase());
          if (r.titleKey) recent24hSet.add(r.titleKey);
        }
      }

      const recycledCandidates = data.deals.filter((d) => {
        if (d.status && d.status !== 'active') return false;
        if (d.isExpired) return false;
        if (!d.asin || d.asin.startsWith('DM')) return false;
        if ((!d.store || d.store === 'amazon') && !/^[A-Z0-9]{10}$/i.test(d.asin)) return false;
        if (d.affiliateUrl && (d.affiliateUrl.includes('/s?k=') || d.affiliateUrl.includes('/deal/'))) return false;
        if (!d.imageUrl || !d.imageUrl.startsWith('http') || d.imageUrl.length < 15) return false;
        if (isMobilePhone(d.title || '')) return false;
        if ([10, 11, 0, 1].includes(new Date().getMonth()) && isSummerWear(d.title || '')) return false;
        if (d.dealPrice > 4500 || d.dealPrice < 80) return false;

        // Ensure not posted in the last 24 hours
        if (d.id && recent24hSet.has(d.id)) return false;
        if (d.asin && recent24hSet.has(d.asin.toUpperCase())) return false;
        const tKey = getTitleKey(d.title);
        if (tKey && recent24hSet.has(tKey)) return false;

        return d.isLootDeal || d.discountPercent >= 30;
      });

      if (recycledCandidates.length > 0) {
        console.log(`♻️ Found ${recycledCandidates.length} recyclable deals posted > 24h ago.`);
        candidates.push(...recycledCandidates);
      }
    }

    console.log(`Found ${candidates.length} unposted candidate loot deals.`);

    // Extract recent post history for dynamic anti-clustering and variety balancing
    const postedRecords = getPostedRecords();
    const validRecent = postedRecords
      .filter((r) => typeof r === 'object' && r.postedAt)
      .sort((a, b) => b.postedAt - a.postedAt);

    const recentTypes = validRecent.slice(0, 6).map((r) => r.productType || (r.title ? getProductType(r) : ''));
    const recentMacros = validRecent.slice(0, 6).map((r) => r.macroCategory || (r.title ? getMacroCategory(r) : ''));
    const lastPostedType = recentTypes[0] || '';
    const lastPostedMacro = recentMacros[0] || '';
    const lastPostedCategory = (validRecent[0] && validRecent[0].category) || '';
    const footwearCountRecent = recentTypes.filter((t) => t === 'footwear').length;
    const techInLast6 = recentMacros.slice(0, 6).filter((m) => m === 'tech_gadgets').length;

    // Quality-weighted scoring: Prioritize Christmas/Winter fashion & footwear (~65%) and Gadgets (~35%)
    const computeDealScore = (d) => {
      let score = d.discountPercent || 0;
      const pType = getProductType(d);
      const dMacro = getMacroCategory(d);

      // 0. Manual Priority ASIN Boost (Top-of-Queue immediate post requested by admin)
      if (d.asin && PRIORITY_ASINS.includes(d.asin.toUpperCase())) {
        score += 500;
      }

      // 0b. SCRAPED FRESHNESS PRIORITY (Balanced so curated Christmas deals stay competitive for 48h):
      if (d.createdAt) {
        const ageHours = (Date.now() - new Date(d.createdAt).getTime()) / (1000 * 60 * 60);
        if (ageHours <= 6) {
          score += 40; // Fresh deal (< 6 hours old)
        } else if (ageHours <= 24) {
          score += 30; // Scraped within 24 hours
        } else if (ageHours <= 48) {
          score += 15; // Scraped within 2 days
        } else if (ageHours > 96) {
          score -= 35; // Stale catalog (> 4 days old)
        }
      }

      // 0c. Amazon 50%+ Dominance Boost (Admin rule: Amazon must account for >= 50% of shared deals):
      if (!d.store || d.store === 'amazon') {
        score += 30; // Strong bonus to prioritize Amazon deals
      }

      const nowDate = new Date();
      const currentMonth = nowDate.getMonth(); // 10 = Nov, 11 = Dec, 0 = Jan, 1 = Feb
      const isWinterSeason = [10, 11, 0, 1].includes(currentMonth);
      const isChristmasSeason = [10, 11].includes(currentMonth); // Nov & Dec
      const isDecPeakXmas = currentMonth === 11 && nowDate.getDate() <= 23;

      // 0d. Deprioritize low-interest clutter & summer-only wear during winter season
      if (/pencil\s*case|pencil\s*box|car\s*mount|air\s*vent|wall\s*sticker|keychain|phone\s*stand|screen\s*guard/i.test(d.title || '')) {
        score -= 80;
      }
      if (isWinterSeason && isSummerWear(d.title || '')) {
        score -= 200; // Hard fallback push-down so summer wear never surfaces during cold season
      }

      // 1. SEASONAL WINTERWEAR & CHRISTMAS FASHION PRIORITY BOOST (Nov-Feb surge in Mizoram):
      if (dMacro === 'winterwear') {
        score += isDecPeakXmas ? 125 : isChristmasSeason ? 105 : isWinterSeason ? 80 : 25;
        // Extra priority for Jackets, Hoodies, Sweatshirts & Woolen Sweaters/Cardigans
        if (/\b(?:hoodie|hoodies|jacket|jackets|puffer|bomber|sweatshirt|sweatshirts|wool|woolen|sweater|sweaters|cardigan|cardigans|pullover)\b/i.test(d.title || '')) {
          score += 45;
        }
      }

      // 2. High Value Demand-Weighted Categories (Backed by Amazon Associates + Cold Season Surge):
      if (dMacro === 'home_kitchen') {
        score += isDecPeakXmas ? 35 : 55;
      }
      if (dMacro === 'beauty') {
        score += isDecPeakXmas ? 40 : 60;
      }
      if (dMacro === 'fashion_lifestyle') {
        score += isDecPeakXmas ? 115 : isChristmasSeason ? 90 : isWinterSeason ? 65 : 35; // Biak In Blazers, Shirts, Smart Pants, Dresses, Sneakers, Smart Shoes
        if (/\b(?:sneaker|sneakers|shoe|shoes|loafer|oxford|derby|boot|boots|smart\s*shoe|formal\s*shoe)\b/i.test(d.title || '')) {
          score += 45; // Strong winter/Christmas sneaker & smart shoe emphasis
        } else if (/\b(?:blazer|formal\s*shirt|smart\s*pants?|trousers?|chinos?|jeans|midi\s*dress|maxi\s*dress|coat)\b/i.test(d.title || '')) {
          score += 25;
        }
      }
      // Tech Gadgets (Boosted alongside Winterwear & Footwear per user request, capped at 2 of last 6):
      if (dMacro === 'tech_gadgets') {
        score += techInLast6 < 2 ? 85 : -25;
        if (d.dealPrice > 2500) score -= 20;
      }

      // 1b. Price Sweet Spot Boost (Aligned with ₹454 avg ordered item & impulse conversion):
      // Mizo shoppers convert highest between ₹199 and ₹799.
      if (isMobilePhone(d.title || '')) {
        score += 40;
      } else if (d.dealPrice >= 199 && d.dealPrice <= 799) {
        score += 55; // Exact ₹454 average order sweet spot!
      } else if (d.dealPrice >= 100 && d.dealPrice <= 1499) {
        score += 35; // Broad impulse sweet spot
      } else if (d.dealPrice > 1499 && d.dealPrice <= 2999) {
        score += 10; // Mid-range (branded shoes, winter jackets)
      } else if (d.dealPrice > 3000) {
        score -= 45; // High ticket penalty: low conversion (1.27% on computers/tablets)
      }

      // 2. High customer rating: ensures quality over cheap junk
      if (d.rating >= 4.3) score += 20;
      else if (d.rating >= 4.0) score += 10;

      // 4. Significant rupee savings (value-for-money brand deals)
      const savings = (d.originalPrice || 0) - (d.dealPrice || 0);
      if (savings >= 1000) score += 15;
      else if (savings >= 500) score += 10;

      // 5. High review volume (trusted products)
      if ((d.ratingsCount || 0) >= 1000) score += 10;

      // 6. DYNAMIC ANTI-CLUSTERING & MACRO-CATEGORY VARIETY BALANCING:
      // a. Immediate back-to-back TECH suppression: Never post tech gadgets two runs in a row!
      if (lastPostedMacro === 'tech_gadgets' && dMacro === 'tech_gadgets') {
        score -= 60; // Strong penalty so feed stays naturally diversified
      }
      // b. Target ~35% Tech/Gadgets: If >= 2 of last 6 posts were tech (>=33%), cool down tech:
      if (techInLast6 >= 2 && dMacro === 'tech_gadgets') {
        score -= 35;
      }

      // c. Immediate back-to-back duplicate product type penalty
      if (lastPostedType && pType === lastPostedType) {
        score -= 50; // Hard suppression so we never post the same product type twice in a row
      }

      // d. Footwear Balancing (Highlight sneakers & smart shoes during Christmas without back-to-back spam)
      if (pType === 'footwear') {
        if (lastPostedType === 'footwear') {
          score -= 35;
        } else if (footwearCountRecent >= 3) {
          score -= 25;
        }
      }

      // d2. Watch / Smartwatch Throttling (Admin requested fewer watches on WhatsApp)
      if (pType === 'smartwatches' || /\b(?:watch|smartwatch|dial\s*(?:men|women)|wrist\s*watch)\b/i.test(d.title || '')) {
        score -= 45;
        if (recentTypes.slice(0, 6).includes('smartwatches')) {
          score -= 75;
        }
      }

      // e. Category alternation penalty
      if (lastPostedCategory && d.category === lastPostedCategory) {
        score -= 15;
      }

      // f. Freshness bonus for macro-categories unrepresented in recent history
      if (!recentMacros.slice(0, 3).includes(dMacro)) {
        score += 25; // Reward unrepresented categories/types
      }

      // g. Gender Audience Balancing (Optimized: ~65% Male/Tech/Unisex, ~35% Female/Beauty/Home):
      const isFemaleOriented =
        d.category === 'beauty' ||
        d.category === 'home_kitchen' ||
        d.store === 'nykaa' ||
        pType === 'women_fashion' ||
        /women|woman|ladies|girl|female|lipstick|kajal|serum|sunscreen|lip\s*balm|skincare|handbag|tote|clutch|earring|necklace|dress|mascara|makeup|facial/i.test(
          d.title || ''
        );

      const recentFemaleCount = validRecent.slice(0, 4).filter((r) => {
        const title = (r.title || '').toLowerCase();
        return (
          r.category === 'beauty' ||
          r.category === 'home_kitchen' ||
          r.store === 'nykaa' ||
          /women|woman|ladies|girl|female|lipstick|kajal|serum|sunscreen|lip\s*balm|skincare|handbag|tote|clutch|earring|necklace|dress|mascara|makeup|facial/i.test(
            title
          )
        );
      }).length;

      if (isFemaleOriented) {
        if (recentFemaleCount === 0) {
          // If no female-targeted deals were posted in the last 4 runs, strongly boost (+45) to ensure women are never neglected
          score += 45;
        } else if (recentFemaleCount >= 2) {
          // If already 2+ of the last 4 deals were female-oriented, cool down to maintain the majority male preference
          score -= 20;
        }
      } else {
        // Male tech, gadgets & sneakers get boosted if female deals already had their turn
        if (recentFemaleCount >= 2) {
          score += 25;
        }
      }

      return score;
    };

    candidates.sort((a, b) => computeDealScore(b) - computeDealScore(a));

    // Diverse category ordering: group by category and interleave
    const byCategory = {};
    for (const d of candidates) {
      const cat = d.category || 'general';
      if (!byCategory[cat]) byCategory[cat] = [];
      byCategory[cat].push(d);
    }

    const orderedCandidates = [];
    const catKeys = Object.keys(byCategory);
    let index = 0;
    let added = true;
    while (added) {
      added = false;
      for (const cat of catKeys) {
        if (byCategory[cat][index]) {
          orderedCandidates.push(byCategory[cat][index]);
          added = true;
        }
      }
      index++;
    }

    // Select top 2 deals per run with guaranteed 50%+ Amazon allocation:
    // Slot 1: ALWAYS top fresh Amazon deal (guarantees Amazon >= 50%)
    // Slot 2: Top fresh loot deal across all stores (Amazon, Flipkart, Ajio, Meesho, Nykaa)
    const toPost = [];
    const seenTitlesInBatch = new Set();
    const seenImagesInBatch = new Set();
    const seenAsinsInBatch = new Set();
    const seenCategoriesInBatch = new Set();
    const seenProductTypesInBatch = new Set();
    const seenMacroInBatch = new Set();

    // Check Priority ASINs first (Manual Admin override)
    for (const d of candidates) {
      if (d.asin && PRIORITY_ASINS.includes(d.asin.toUpperCase())) {
        toPost.push(d);
        if (d.title) seenTitlesInBatch.add(getTitleKey(d.title));
        if (d.imageUrl) seenImagesInBatch.add(getImageKey(d.imageUrl));
        seenAsinsInBatch.add(d.asin.toUpperCase());
        seenProductTypesInBatch.add(getProductType(d));
        seenCategoriesInBatch.add(d.category || 'general');
        seenMacroInBatch.add(getMacroCategory(d));
        if (toPost.length >= 2) break;
      }
    }

    // Hard Gadgets Quota Gate: allow up to 2 of last 6 posts (33%) so Gadgets + Winterwear both shine
    const techQuotaFull = techInLast6 >= 2 || lastPostedMacro === 'tech_gadgets';

    // Step 1: Ensure Slot 1 is an Amazon deal (Guarantees Amazon >= 50% across every run)
    if (toPost.length < 1) {
      const topAmazon =
        candidates.find((d) => {
          const isAmz = !d.store || d.store === 'amazon';
          if (!isAmz) return false;
          if (techQuotaFull && getMacroCategory(d) === 'tech_gadgets') return false;
          const tKey = getTitleKey(d.title);
          const imgKey = getImageKey(d.imageUrl);
          const asinKey = d.asin ? d.asin.toUpperCase() : null;
          if (tKey && seenTitlesInBatch.has(tKey)) return false;
          if (imgKey && seenImagesInBatch.has(imgKey)) return false;
          if (asinKey && seenAsinsInBatch.has(asinKey)) return false;
          return true;
        }) ||
        candidates.find((d) => {
          const isAmz = !d.store || d.store === 'amazon';
          if (!isAmz) return false;
          const tKey = getTitleKey(d.title);
          const imgKey = getImageKey(d.imageUrl);
          const asinKey = d.asin ? d.asin.toUpperCase() : null;
          if (tKey && seenTitlesInBatch.has(tKey)) return false;
          if (imgKey && seenImagesInBatch.has(imgKey)) return false;
          if (asinKey && seenAsinsInBatch.has(asinKey)) return false;
          return true;
        });

      if (topAmazon) {
        toPost.push(topAmazon);
        const tKey = getTitleKey(topAmazon.title);
        const imgKey = getImageKey(topAmazon.imageUrl);
        const asinKey = topAmazon.asin ? topAmazon.asin.toUpperCase() : null;
        if (tKey) seenTitlesInBatch.add(tKey);
        if (imgKey) seenImagesInBatch.add(imgKey);
        if (asinKey) seenAsinsInBatch.add(asinKey);
        seenProductTypesInBatch.add(getProductType(topAmazon));
        seenCategoriesInBatch.add(topAmazon.category || 'general');
        seenMacroInBatch.add(getMacroCategory(topAmazon));
      }
    }

    // Step 2: Select Slot 2 with STRICT Anti-Clustering & Macro Variety Balancing
    // (Ensure we NEVER post 2 tech deals in one run; diversify with Winterwear, Home/Kitchen, Fashion, Beauty)
    if (toPost.length < 2) {
      for (const d of candidates) {
        if (toPost.includes(d)) continue;
        const tKey = getTitleKey(d.title);
        const imgKey = getImageKey(d.imageUrl);
        const asinKey = d.asin ? d.asin.toUpperCase() : null;
        const pType = getProductType(d);
        const cat = d.category || 'general';
        const dMacro = getMacroCategory(d);

        if (tKey && seenTitlesInBatch.has(tKey)) continue;
        if (imgKey && seenImagesInBatch.has(imgKey)) continue;
        if (asinKey && seenAsinsInBatch.has(asinKey)) continue;

        // STRICT RULE: Never post 2 tech/gadget deals in the same 2-deal run, and respect 35% quota!
        if (dMacro === 'tech_gadgets' && (seenMacroInBatch.has('tech_gadgets') || techQuotaFull)) continue;

        // Strict batch diversity: distinct product type, category & macro category
        if (seenProductTypesInBatch.has(pType)) continue;
        if (seenCategoriesInBatch.has(cat)) continue;
        if (seenMacroInBatch.has(dMacro)) continue;
        if (pType === 'footwear' && lastPostedType === 'footwear') continue;

        toPost.push(d);
        const atKey = getTitleKey(d.title);
        const aimgKey = getImageKey(d.imageUrl);
        const aasinKey = d.asin ? d.asin.toUpperCase() : null;
        if (atKey) seenTitlesInBatch.add(atKey);
        if (aimgKey) seenImagesInBatch.add(aimgKey);
        if (aasinKey) seenAsinsInBatch.add(aasinKey);
        seenMacroInBatch.add(dMacro);
        break;
      }
    }

    // Step 3: Fallback if strict diversity didn't find 2nd deal
    if (toPost.length < 2) {
      for (const d of candidates) {
        if (toPost.includes(d)) continue;
        const asinKey = d.asin ? d.asin.toUpperCase() : null;
        if (asinKey && seenAsinsInBatch.has(asinKey)) continue;
        const dMacro = getMacroCategory(d);
        // Even in fallback: STRICTLY reject a 2nd tech deal or tech when 35% quota is full
        if (dMacro === 'tech_gadgets' && (seenMacroInBatch.has('tech_gadgets') || techQuotaFull)) continue;
        toPost.push(d);
        if (toPost.length >= 2) break;
      }
    }
    let postedCount = 0;
    let postedToFbThisCycle = false;

    for (const deal of toPost) {

      const dealUrl = `https://mizodeals.com/deals/${deal.id}`;
      const caption = formatMessage(deal, dealUrl);
      console.log(`Evaluating deal: "${deal.title.slice(0, 40)}..." (${deal.discountPercent}% OFF, store: ${deal.store || 'amazon'})`);

      let rawImg = deal.imageUrl || '';

      // 1. Live Amazon Availability & Deal Status Verification Gate
      if ((!deal.store || deal.store === 'amazon') && deal.asin && /^[A-Z0-9]{10}$/i.test(deal.asin)) {
        try {
          const verifyRes = await fetch(`https://mizodeals.com/api/deal?asin=${deal.asin}`, { signal: AbortSignal.timeout(6000) });
          if (verifyRes.ok) {
            const verifyData = await verifyRes.json();
            if (verifyData.success) {
              if (verifyData.isAvailable === false) {
                console.warn(`[SKIP - LIVE OUT OF STOCK] Deal ${deal.id} (${deal.asin}) is out of stock / expired on Amazon. Skipping.`);
                recordPostedDeal(deal);
                continue;
              }
              if (typeof verifyData.discountPercent === 'number' && verifyData.discountPercent < 15) {
                console.warn(`[SKIP - LIVE DISCOUNT TOO LOW] Deal ${deal.id} discount dropped to ${verifyData.discountPercent}%. Skipping.`);
                recordPostedDeal(deal);
                continue;
              }
              if (verifyData.imageUrl && verifyData.imageUrl.startsWith('http') && !verifyData.imageUrl.includes('images-eu.ssl-images-amazon')) {
                rawImg = verifyData.imageUrl;
              }
              if (verifyData.title) {
                deal.title = verifyData.title;
              }
              if (typeof verifyData.livePrice === 'number' && verifyData.livePrice > 0) {
                deal.dealPrice = verifyData.livePrice;
              }
              if (typeof verifyData.liveMrp === 'number' && verifyData.liveMrp > 0) {
                deal.originalPrice = verifyData.liveMrp;
              }
              if (typeof verifyData.discountPercent === 'number') {
                deal.discountPercent = verifyData.discountPercent;
              }
            }
          }
        } catch (vErr) {
          console.warn(`[LIVE VERIFY NOTICE] Deal ${deal.id}:`, vErr.message);
        }
      }

      let thumbBuffer = null;
      let fullImageBuffer = null;

      if (rawImg.includes('dealsmagnet.com/images/') && rawImg.includes('-s-')) {
        rawImg = rawImg.replace('-s-', '-m-');
      }
      if (deal.store === 'flipkart' && rawImg.includes('flixcart.com')) {
        rawImg = rawImg.replace(/\/image\/\d+\/\d+\//, '/image/832/832/');
      }
      if (deal.store === 'myntra' && rawImg.includes('myntassets.com')) {
        rawImg = rawImg.replace(/(?:dpr_[^,]+,)?(?:q_\d+,)?(?:w_\d+,)?(?:c_limit,)?(?:fl_progressive\/)?/, 'h_1440,q_95,w_1080/');
      }
      if (deal.store === 'meesho' && rawImg.includes('images.meesho.com') && rawImg.endsWith('.webp')) {
        rawImg = rawImg.replace(/\.webp$/i, '.jpg');
      }
      if (rawImg.includes('media-amazon.com')) {
        rawImg = rawImg.replace(/\._[A-Z0-9_,]+_\./i, '._SL800_.');
      }
      if (rawImg.includes('images-eu.ssl-images-amazon.com')) {
        rawImg = `https://m.media-amazon.com/images/P/${deal.asin.toUpperCase()}.01.MAIN._SL800_.jpg`;
      }

      // Fetch authentic image and decode via sharp into Jimp
      let img = null;
      try {
        if (rawImg && rawImg.startsWith('http')) {
          const fetchRes = await fetch(rawImg, { signal: AbortSignal.timeout(7000) });
          if (fetchRes.ok) {
            const rawBuffer = Buffer.from(await fetchRes.arrayBuffer());
            if (rawBuffer.length > 200) {
              const convertedJpeg = await sharp(rawBuffer).jpeg({ quality: 90 }).toBuffer();
              img = await Jimp.read(convertedJpeg);
            }
          }
        }
      } catch (imgErr) {
        console.warn(`[IMAGE FETCH/DECODE NOTICE] Deal ${deal.id}:`, imgErr.message);
      }

      // STRICT BLANK/CORRUPT IMAGE CHECK: Reject any image smaller than 80x80 pixels
      if (!img || img.bitmap.width < 80 || img.bitmap.height < 80) {
        console.warn(`[SKIP - BLANK/CORRUPT IMAGE] Deal ${deal.id} (${deal.title.slice(0, 30)}) has invalid image size ${img ? img.bitmap.width + 'x' + img.bitmap.height : 'null'}. Skipping.`);
        recordPostedDeal(deal);
        continue;
      }

      try {
        // 1. High-resolution square canvas (800x800) for WhatsApp Group full-width photo
        const groupSize = 800;
        const groupCanvas = new Jimp({ width: groupSize, height: groupSize, color: 0xffffffff });
        const groupImg = img.clone();
        groupImg.scaleToFit({ w: 760, h: 760 });
        const gx = Math.round((groupSize - groupImg.bitmap.width) / 2);
        const gy = Math.round((groupSize - groupImg.bitmap.height) / 2);
        groupCanvas.composite(groupImg, gx, gy);
        fullImageBuffer = Buffer.from(await groupCanvas.getBuffer('image/jpeg', { quality: 85 }));

        // 2. Generate 1.91:1 widescreen canvas (500x262) for WhatsApp Channel Hero Card
        const canvasW = 500;
        const canvasH = 262;
        const canvas = new Jimp({ width: canvasW, height: canvasH, color: 0xffffffff });

        // Gracefully scale product image with comfortable margins
        img.scaleToFit({ w: 460, h: 242 });

        // Center product image on pure white canvas
        const x = Math.round((canvasW - img.bitmap.width) / 2);
        const y = Math.round((canvasH - img.bitmap.height) / 2);
        canvas.composite(img, x, y);

        thumbBuffer = Buffer.from(await canvas.getBuffer('image/jpeg', { quality: 80 }));
      } catch (renderErr) {
        console.warn(`[CANVAS RENDER FAILED] Deal ${deal.id}:`, renderErr.message);
      }

      // Strictly require both valid full image and thumbnail before posting
      if (!fullImageBuffer || !thumbBuffer) {
        console.warn(`[SKIP - NO BUFFERS] Deal ${deal.id} canvas buffers missing. Skipping.`);
        recordPostedDeal(deal);
        continue;
      }

      const savings = deal.originalPrice - deal.dealPrice;
      const savingsText = savings > 0 ? ` (Save ${formatINR(savings)})` : '';
      const cleanTitleText = cleanTitle(deal.title);
      const descriptionText = `Deal Price: ${formatINR(deal.dealPrice)} ~${formatINR(deal.originalPrice)}~${savingsText} (${deal.discountPercent}% OFF)`;

      const msgPayload = {
        text: caption,
        linkPreview: {
          'matched-text': dealUrl,
          title: cleanTitleText,
          description: descriptionText,
          jpegThumbnail: thumbBuffer,
        },
      };

      try {
        let postedToChannel = false;
        let postedToGroup = false;

        // 1. Post to Authorized Mizodeals Group(s) as Full-Width HD Photo Message (with native card fallback)
        for (const targetGroup of targetGroupJids) {
          try {
            const groupPayload = fullImageBuffer
              ? { image: fullImageBuffer, caption }
              : (rawImg && rawImg.startsWith('http')
                  ? { image: { url: rawImg }, caption }
                  : msgPayload);

            await sock.sendMessage(targetGroup, groupPayload);
            postedToGroup = true;
            console.log(`👥 [Group Full Photo] Posted deal to "${targetGroup}": ${deal.title.slice(0, 30)}`);
          } catch (grpErr) {
            console.error(`Failed to post photo to Group (${targetGroup}), fallback to card:`, grpErr.message);
            try {
              await sock.sendMessage(targetGroup, msgPayload);
              postedToGroup = true;
              console.log(`👥 [Group Card Fallback] Posted deal to "${targetGroup}": ${deal.title.slice(0, 30)}`);
            } catch (fallbackErr) {
              console.error(`Group fallback failed for ${targetGroup}:`, fallbackErr.message);
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }

        // Wait 1.5 seconds to let the WebSocket pipeline settle cleanly
        await new Promise((resolve) => setTimeout(resolve, 1500));

        // 2. Post to Channel (Ultra-reliable native linkPreview card over WebSocket)
        try {
          await sock.sendMessage(channelJid, msgPayload);
          postedToChannel = true;
          console.log(`📢 [Channel] Posted deal: ${deal.title.slice(0, 30)}`);
        } catch (chanErr) {
          console.error(`Failed to post to Channel:`, chanErr.message);
        }

        // Wait 2 seconds before Facebook
        await new Promise((resolve) => setTimeout(resolve, 2000));

        // 3. Post to Facebook Page (Smart Anti-Spam Gate)
        if (FB_PAGE_ID && FB_PAGE_ACCESS_TOKEN && !postedToFbThisCycle) {
          const fbCheck = canPostToFacebook(deal);
          if (fbCheck.allowed) {
            try {
              const ok = await postToFacebookPage(deal, caption, fullImageBuffer);
              if (ok) {
                lastFbPostTime = Date.now();
                postedToFbThisCycle = true;
                console.log(`📘 [Facebook Gate] Cooldown started: Next FB post eligible in 2.5 hours.`);
              }
            } catch (fbErr) {
              console.error(`Failed to post to Facebook Page:`, fbErr.message);
            }
          } else {
            console.log(`📘 [Facebook Gate] Skipped FB: ${fbCheck.reason}`);
          }
        }

        // ONLY record deal if it actually got posted to at least one active destination
        if (postedToChannel || postedToGroup || postedToFbThisCycle) {
          recordPostedDeal(deal);
          postedCount++;
          console.log(`✅ [${postedCount}/${toPost.length}] Successfully broadcast deal card: ${deal.id} - ${deal.title.slice(0, 30)}`);
        } else {
          console.warn(`⚠️ Deal ${deal.id} not recorded: All destinations failed. Checking socket health...`);
          if (!isConnected || !activeSock) {
            console.error(`🚨 Fatal WhatsApp socket disconnect during cycle. Triggering instant reconnect...`);
            triggerReconnect(2000);
            break;
          }
        }

        // Wait 10 seconds between posts to keep broadcast clean
        if (postedCount < toPost.length) {
          await new Promise((resolve) => setTimeout(resolve, 10000));
        }
      } catch (postErr) {
        console.error(`Failed to post deal ${deal.id}:`, postErr.message);
        if (
          postErr.message?.includes('Connection Closed') ||
          postErr.message?.includes('connection closed') ||
          postErr.message?.includes('not connected') ||
          postErr.message?.includes('Stream Errored') ||
          postErr.message?.includes('statusCode: 428')
        ) {
          console.error(`🚨 Fatal WhatsApp socket disconnect (${postErr.message}). Triggering instant reconnect...`);
          triggerReconnect(2000);
          break;
        }
      }
    }

    console.log(`✨ Completed check cycle: Successfully posted ${postedCount} deals.`);
    if (postedCount > 0) {
      lastSuccessfulPostTime = Date.now();
    }

    // Trigger background harvest for next cycle after deals are already posted
    try {
      const harvestLimit = currentSource === 'indiadesire' ? 70 : currentSource === 'amazon' ? 50 : currentSource === 'myntra' ? 40 : 35;
      const harvestUrl = `https://mizodeals.com/api/multi-scraper?autoPublish=true&source=${currentSource}&limit=${harvestLimit}`;
      fetch(harvestUrl, { signal: AbortSignal.timeout(60000) })
        .then((r) => r.json())
        .then((d) => console.log(`🌾 Background harvest synced: ${d.count || 0} deals (${d.insertedCount || 0} new)`))
        .catch((e) => console.log('🌾 Background sync notice:', e.message));
    } catch (e) {}
  } catch (err) {
    console.error('Error in checkAndPostDeals:', err.message);
  }
}

startBot();
