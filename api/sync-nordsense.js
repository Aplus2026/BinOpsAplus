// /api/sync-nordsense.js
//
// Vercel serverless function that pulls live fill-level data from Nordsense
// and updates matching bins in your Supabase `bins` table by street address.
//
// SETUP REQUIRED IN VERCEL PROJECT SETTINGS → Environment Variables:
//   NORDSENSE_TENANT       = a-plus
//   NORDSENSE_API_TOKEN    = 10d16232-95e3-4926-83e1-a482b64b5fd5
//   SUPABASE_URL           = https://YOUR_PROJECT.supabase.co
//   SUPABASE_SERVICE_KEY   = your service_role key (NOT the anon key — needed to write)
//
// Assumed Supabase `bins` table columns (adjust names below to match yours):
//   id, address (text), fill_level_percentage (int), fill_level_status (text),
//   nordsense_id (text, nullable), last_synced_at (timestamptz)
//
// Call this endpoint manually (GET /api/sync-nordsense) or wire it to a
// Vercel Cron Job (vercel.json) to run automatically, e.g. every hour.

const NORDSENSE_URL = 'https://eu-central-1.legacy-api.nordsense.com/';

// Simple address normalizer so "123 Main St." matches "123 main st"
function normalizeAddress(addr) {
  if (!addr) return '';
  return addr
    .toLowerCase()
    .replace(/[.,#]/g, '')
    .replace(/\bstreet\b/g, 'st')
    .replace(/\bavenue\b/g, 'ave')
    .replace(/\bboulevard\b/g, 'blvd')
    .replace(/\broad\b/g, 'rd')
    .replace(/\bdrive\b/g, 'dr')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchAllContainers() {
  const limit = 50;
  let offset = 0;
  let total = Infinity;
  const all = [];

  while (offset < total) {
    const res = await fetch(NORDSENSE_URL, {
      method: 'POST',
      headers: {
        tenant: process.env.NORDSENSE_TENANT,
        'api-token': process.env.NORDSENSE_API_TOKEN,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        TYPE: 'QUERY',
        name: 'GET_CONTAINER_LIST_ITEMS',
        payload: { offset, limit },
      }),
    });

    if (!res.ok) {
      throw new Error(`Nordsense API error: ${res.status} ${await res.text()}`);
    }

    const json = await res.json();
    const containers = json?.data?.containers || [];
    total = Number(json?.data?.total ?? containers.length);
    all.push(...containers);
    offset += limit;

    // Safety valve in case `total` is ever wrong/missing
    if (containers.length === 0) break;
  }

  return all;
}

async function getSupabaseBins() {
  const res = await fetch(
    `${process.env.SUPABASE_URL}/rest/v1/bins?select=id,address,nordsense_id`,
    {
      headers: {
        apikey: process.env.SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}`,
      },
    }
  );
  if (!res.ok) throw new Error(`Supabase read error: ${res.status} ${await res.text()}`);
  return res.json();
}

async function updateSupabaseBin(binId, updates) {
  const res = await fetch(
    `${process.env.SUPABASE_URL}/rest/v1/bins?id=eq.${binId}`,
    {
      method: 'PATCH',
      headers: {
        apikey: process.env.SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}`,
        'content-type': 'application/json',
        Prefer: 'return=minimal',
      },
      body: JSON.stringify(updates),
    }
  );
  if (!res.ok) throw new Error(`Supabase update error (bin ${binId}): ${res.status} ${await res.text()}`);
}

export default async function handler(req, res) {
  try {
    const [containers, bins] = await Promise.all([
      fetchAllContainers(),
      getSupabaseBins(),
    ]);

    // Build a lookup of normalized address -> bin record
    const binsByAddress = new Map();
    for (const bin of bins) {
      binsByAddress.set(normalizeAddress(bin.address), bin);
    }

    const matched = [];
    const unmatched = [];

    for (const c of containers) {
      const fullAddress = [c.address_first_line, c.address_second_line]
        .filter(Boolean)
        .join(' ');
      const key = normalizeAddress(fullAddress);
      const bin = binsByAddress.get(key);

      if (bin) {
        await updateSupabaseBin(bin.id, {
          fill_level_percentage: c.fill_level_percentage,
          fill_level_status: c.fill_level_status,
          nordsense_id: c.id,
          last_synced_at: new Date().toISOString(),
        });
        matched.push({ bin_id: bin.id, address: bin.address, fill: c.fill_level_percentage });
      } else {
        unmatched.push({ nordsense_address: fullAddress, fill: c.fill_level_percentage });
      }
    }

    res.status(200).json({
      synced_at: new Date().toISOString(),
      total_containers: containers.length,
      matched_count: matched.length,
      unmatched_count: unmatched.length,
      matched,
      unmatched, // review these — likely just need address formatting fixes
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
}
