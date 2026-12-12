import type { Deal } from '../../src/types';
import { INITIAL_DEALS } from '../../src/data/deals';

interface Env {
  DB: D1Database;
  AMAZON_PARTNER_TAG?: string;
}

export const onRequestGet: PagesFunction<Env> = async (context) => {
  const { env, request } = context;
  const url = new URL(request.url);
  const category = url.searchParams.get('category');
  const store = url.searchParams.get('store');
  const status = url.searchParams.get('status') || 'active';
  const isLoot = url.searchParams.get('loot');
  const limit = Math.min(parseInt(url.searchParams.get('limit') || '100', 10), 500);

  if (!env.DB) {
    // Fallback to static seed deals if DB binding not available in dev
    let filtered = INITIAL_DEALS;
    if (status !== 'all') {
      filtered = filtered.filter((d) => d.status === status);
    }
    if (category && category !== 'all') {
      if (category === 'mobiles') {
        filtered = filtered.filter((d) => /phone|5g|galaxy|redmi|poco|oneplus|motorola|vivo|iqoo|pixel/i.test(d.title));
      } else {
        filtered = filtered.filter((d) => d.category === category);
      }
    }
    return new Response(JSON.stringify({ success: true, count: filtered.length, deals: filtered, source: 'fallback' }), {
      headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
    });
  }

  try {
    let query = 'SELECT * FROM deals WHERE 1=1';
    const params: any[] = [];

    if (status !== 'all') {
      query += ' AND status = ?';
      params.push(status);
    }

    if (category && category !== 'all') {
      if (category === 'mobiles') {
        query += " AND (category = 'mobiles' OR lower(title) LIKE '%phone%' OR lower(title) LIKE '%5g%' OR lower(title) LIKE '%galaxy%' OR lower(title) LIKE '%redmi%' OR lower(title) LIKE '%poco%' OR lower(title) LIKE '%oneplus%' OR lower(title) LIKE '%motorola%' OR lower(title) LIKE '%vivo%' OR lower(title) LIKE '%iqoo%' OR lower(title) LIKE '%pixel%')";
      } else {
        query += ' AND category = ?';
        params.push(category);
      }
    }

    if (store && store !== 'all') {
      query += ' AND store = ?';
      params.push(store);
    }

    if (isLoot === 'true') {
      query += ' AND is_loot_deal = 1';
    }

    query += ' ORDER BY created_at DESC LIMIT ?';
    params.push(limit);

    const targetTag = env.AMAZON_PARTNER_TAG || 'lalmalsawmtlu-21';
    const { results } = await env.DB.prepare(query).bind(...params).all();

    // Filter out any stale/legacy deals that contain search collection URLs (/s?k=) or broken placeholder images, or religious idols
    const validRows = (results || []).filter((row: any) => {
      if (!row.asin || row.asin.startsWith('DM')) return false;
      const isAmz = !row.store || row.store === 'amazon';
      if (isAmz && !/^[A-Z0-9]{10}$/i.test(row.asin)) return false;
      if (row.affiliate_url && (row.affiliate_url.includes('/s?k=') || row.affiliate_url.includes('/deal/'))) return false;
      
      // Strict image check: exclude empty, short, or placeholder/broken images
      if (!row.image_url || typeof row.image_url !== 'string' || row.image_url.length < 15) return false;
      if (
        row.image_url.includes('.svg') ||
        row.image_url.includes('gears') ||
        row.image_url.includes('placeholder') ||
        row.image_url.includes('imagenotavailable') ||
        row.image_url.includes('promos/') ||
        row.image_url.includes('white-star-display')
      ) return false;
      
      // Strictly exclude religious idols, murtis, puja/pooja items, and deity statues
      const title = row.title || '';
      if (
        /\b(?:idol|idols|murti|murtis|puja|pooja|mandir|temple\s*idol|havan|aarti|diya|diyas|shankh|rudraksha|yantra|dhoop|agarbatti|incense\s*stick|pooja\s*thali|puja\s*thali|shivling|lingam)\b/i.test(title) ||
        /\b(?:ganesh|ganesha|ganpati|shiva|shiv|shivaay|adiyogi|mahadev|krishna|radha|hanuman|saraswati|lakshmi|laxmi|durga|kali|vishnu|balaji|tirupati|sai\s*baba|ram\s*lalla|shree\s*ram\s*idol|buddha)\b/i.test(title) ||
        /\b(?:god\s*idol|goddess\s*idol|religious\s*statue|spiritual\s*statue|brass\s*idol|polyresin\s*idol|deity\s*statue)\b/i.test(title)
      ) return false;

      // Strictly exclude Sarees & Desi/Indian ethnic wear (low demand in Mizoram)
      if (/\b(?:saree|sarees|sari|saris|kurta|kurtas|kurti|kurtis|salwar|churidar|churidaar|anarkali|lehenga|lahenga|ghagra|dupatta|patiala|sharara|gharara|dhoti|sherwani|bandhgala|nehru\s*jacket|ethnic\s*(?:wear|set|dress|dresses|motifs|top|kurta|suit|leather)|banarasi|kanjivaram|paithani|petticoat|blouse\s*piece|saree\s*pin|palazzo\s*set)\b/i.test(title)) {
        return false;
      }

      // Strictly hide Summer Wear during cold season (Nov-Feb in Mizoram)
      const currentMonth = new Date().getMonth();
      const isWarmItem = /\b(?:hoodie|hoodies|jacket|jackets|sweater|sweaters|sweatshirt|sweatshirts|fleece|cardigan|cardigans|muffler|mufflers|beanie|beanies|lukhum|scarf|scarves|woolen|pullover|socks?|overcoat|windcheater|puffer|shawl|thermal|winter)\b/i.test(title);
      if (
        [10, 11, 0, 1].includes(currentMonth) &&
        !isWarmItem &&
        /\b(?:t-?shirts?|t\s+shirts?|tees?|polo\s*(?:t-?shirt|shirt|tee|neck)?|half\s*sleeves?|short\s*sleeves?|cap\s*sleeves?|sleeveless|crop\s*tops?|tank\s*tops?|camisoles?|spaghetti\s*straps?|halter\s*neck|tube\s*tops?|off\s*shoulders?|backless|bralettes?|strappy\s*tops?|smocked|flared\s*sleeves?\s*top|peplum\s*tops?|chiffon\s*tops?|georgette\s*tops?|summer\s*(?:wear|dress|top|shirt|pant|collection|casual)|beach\s*wear|swim\s*suit|swim\s*wear|bikini|sundress|sun\s*dress|slip\s*dress|rompers?|playsuits?|shorts?|bermudas?|capris?|boxers?|boardshorts?|cotton\s*shorts?|denim\s*shorts?|cargo\s*shorts?|gym\s*shorts?|running\s*shorts?|nighty|nightgown|flip\s*-?flops?|sliders?|sandals?|slippers?|chappals?|floaters?|open\s*toe|linen\s*shirts?)\b/i.test(title)
      ) {
        return false;
      }

      return true;
    });

    // Map database snake_case columns back to Deal interface
    const mappedDeals: Deal[] = validRows.map((row: any) => {
      const store = row.store || 'amazon';
      let affiliateUrl = row.affiliate_url;
      if (!affiliateUrl || store === 'amazon') {
        const cleanAsin = row.asin.toUpperCase();
        affiliateUrl = `https://www.amazon.in/dp/${cleanAsin}?tag=${targetTag}`;
      } else if (store === 'meesho' && affiliateUrl && affiliateUrl.includes('af_invite/') && !affiliateUrl.includes('ext_id=')) {
        const pIdMatch = affiliateUrl.match(/[?&]p_id=([0-9a-zA-Z]+)/i);
        if (pIdMatch && pIdMatch[1]) {
          affiliateUrl = affiliateUrl.includes('?') ? `${affiliateUrl}&ext_id=${pIdMatch[1]}` : `${affiliateUrl}?ext_id=${pIdMatch[1]}`;
        }
      }

      return {
        id: row.id,
        asin: row.asin,
        title: row.title,
        category: row.category,
        store: store,
        originalPrice: row.original_price,
        dealPrice: row.deal_price,
        currentPrice: row.current_price,
        discountPercent: row.discount_percent,
        rating: row.rating,
        ratingsCount: row.ratings_count,
        imageUrl:
          row.image_url && row.image_url.includes('dealsmagnet.com/images/') && row.image_url.includes('-s-')
            ? row.image_url.replace('-s-', '-m-')
            : row.image_url,
        affiliateUrl: affiliateUrl,
        status: row.status,
        isLootDeal: Boolean(row.is_loot_deal),
        couponText: row.coupon_text,
        description: row.description,
        createdAt: row.created_at,
        lastCheckedAt: row.last_checked_at,
        verifiedAt: row.verified_at,
      };
    });

    // If database is empty (e.g. freshly created), return INITIAL_DEALS as fallback
    if (mappedDeals.length === 0 && !category) {
      return new Response(
        JSON.stringify({ success: true, count: INITIAL_DEALS.length, deals: INITIAL_DEALS, source: 'seed' }),
        { headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' } }
      );
    }

    return new Response(
      JSON.stringify({
        success: true,
        count: mappedDeals.length,
        deals: mappedDeals,
        source: 'd1',
      }),
      {
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'public, max-age=60',
        },
      }
    );
  } catch (error: any) {
    return new Response(
      JSON.stringify({ success: false, error: error?.message || 'Database query error' }),
      {
        status: 500,
        headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
      }
    );
  }
};
