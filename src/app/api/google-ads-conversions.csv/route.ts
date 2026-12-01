/**
 * GET/HEAD /api/google-ads-conversions.csv
 *
 * Alias of /api/google-ads-csv-export with a .csv path. Google Ads Data
 * Manager's HTTPS source rejects any URL that doesn't end in .csv or .tsv,
 * so this is the address configured there. Same auth, same behaviour.
 */
export { GET, HEAD } from "../google-ads-csv-export/route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
