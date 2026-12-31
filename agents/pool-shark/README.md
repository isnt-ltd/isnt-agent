# Pool Shark

Pool Shark helps pool maintenance businesses discover potential customers by exploring a neighborhood on a map. The operator chooses a geographic area, searches actual property records and aerial imagery, and reviews potential pools before using any result.

This reference application uses the [framework SDK](../../docs/developers/application-sdk.md) directly from the checkout. It has a separate dependency lock. The map requests third-party tiles and a neighborhood search retrieves live parcel data and imagery. For an offline exercise, run the [browser test](#verify) with mocked network responses. Use synthetic records for contributions and keep local exports, photos and search results private.

## Run locally

From the repository root, use Node 24 or newer, npm and installed local PostgreSQL command-line tools (`initdb`, `pg_ctl`, `psql`, `createdb`).

```sh
npm ci
npm ci --prefix runtime-fixture
npm ci --prefix agents/pool-shark
npm --prefix agents/pool-shark run build
npm --prefix agents/pool-shark run discovery
```

Open [Pool Shark](http://127.0.0.1:5194/). The integrated local host creates its own disposable PostgreSQL database and uses the shared run service, scoped data access, outbox dispatcher and application report activity with controlled scheduling. Stop the launcher with Ctrl-C to remove its owned temporary database. The address bar includes a search link after submission. Reopen it in another tab on the same machine while the launcher is running to recover that search and its reviews. The launcher clears reports, review decisions and aerial crops when it stops. Download your shortlist before shutdown to keep the confirmed addresses. Set `POOL_SHARK_PORT` to choose another unused loopback port.

The standalone map planner is also available with `npm --prefix agents/pool-shark run dev`. Its discovery endpoint reports that discovery is unavailable.

## Public demonstration

Build and launch the public profile with `POOL_SHARK_PUBLIC=1` on both commands. It serves the application under `/poolshark/` and expects an HTTPS reverse proxy that preserves that prefix and the Host header for `POOL_SHARK_PUBLIC_ORIGIN` (required, for example `https://pool.example`). The framework API and disposable database remain private to the host. The public host listens on port 5194 by default; the default bind address is loopback. Set `POOL_SHARK_PUBLIC_BIND=0.0.0.0` only behind an isolated proxy. The health endpoint is `/poolshark/healthz` and does not open a visitor session.

Visitors receive an opaque secure cookie when their first valid search or address lookup is admitted and can reopen their searches in the same browser for 30 minutes. Browsing the map does not consume a visitor slot. If the shared capacity is exhausted, the map remains available and the search controls display an explanation. Searches, cropped evidence, reviews and downloads require the same live visitor session; a search link alone does not grant access. A session permits three searches and twelve address lookups. The host permits eight simultaneous sessions, one active search and two active address lookups. A public search stops retrying after approximately two minutes. The host also limits admission to 120 searches and 600 address lookups per process. Expired sessions are discarded; framework reports remain in the disposable database until the host stops. Locally saved campaign and estimate drafts remain in the browser. Public mode disables paid photo checks regardless of the local vision setting. Automatic neighborhood searching is off initially to conserve the visitor's search allowance.

The public profile serves the HTML and API responses with `Cache-Control: no-store`. The reverse proxy must respect those headers and preserve the browser's Origin and cookies. Expose only the public preview port through the HTTPS proxy.

## Choose a market

The national map opens with a bundled U.S. Census snapshot. Bigger dots mean more detached housing units. Gold identifies counties in the upper quarter for **both** detached homes and county median household income. The comparison covers counties with measurements for each quantity. Select a dot or use **Find a county by name** if markers overlap. County statistics describe market size and income. Estimating service demand or profit also takes local pool observations, prices and operating costs.

Select a county or zoom straight into a residential block. With no existing pin, at zoom level 16 or closer, the map searches a quarter mile around its center after movement stops. Uncheck the automatic search option to place the pin manually. The pin determines which public parcel and imagery sources Pool Shark checks, including when you pan across a county line. Each result identifies the actual source and imagery year. Automatic neighborhood search never triggers a paid model call.

The bundled 2020–2024 five-year ACS release covers 3,222 counties and equivalents in all 50 states, DC and Puerto Rico. It combines detached units (B25024), median household income (B19013) and Census Gazetteer coordinates by county FIPS. The file retains margins of error and missing values. A local Python 3 refresh worker checks for newer matching public releases, validates the join and replaces the snapshot atomically. No credentials are needed. Run the first command to update the source for the next build. Run the second in its own terminal to maintain a built preview weekly. Reload the page for a newly published snapshot; Ctrl-C stops the worker.

```sh
npm --prefix agents/pool-shark run markets:refresh
npm --prefix agents/pool-shark run markets:watch -- --output dist/markets.json
```

## Search a neighborhood

1. Find a street address or place a pin on the map.
2. Choose a ¼- or ½-mile radius around a U.S. pin. At the nationwide zoom, the first click opens the neighborhood so you can refine the center.
3. Select **Search for pools**. Pool Shark looks up the county, finds property records for that area and checks the aerial imagery. Open **Sources for this search** to see which records and image year it used.
4. Select a property on the map or in the list. Inspect the original aerial crop, the estimated water surface and the parcel address. Choose **Confirm pool** to shortlist the property or **Rule out** to dismiss it. Leave it in **To review** when the photo is inconclusive.
5. Open **Shortlist** to see confirmed properties on the map and download their addresses as a CSV. **Undo decision** sends a property back to review. **Edit search area** returns to the map controls. Bookmark the search link before starting a different search if you want to revisit it during this session.

Results are potential matches from a local color-and-shape detector, limited to 24 candidates per search. The image year and source are reported. A human should confirm whether a candidate is a pool and whether it is still present. An operator can prepare estimate drafts after review. This app has no mail or owner-lookup integration.

## Check photos and draft estimates

Enable the optional vision reviewer by starting the local host with `POOL_SHARK_VISION=1` and a server-side `OPENAI_API_KEY`. Choose **Check photos with vision** on a completed search to send its aerial crops to OpenAI for paid processing. Photos can reveal a location even without a street address. Check permission to share imagery before enabling this option. The pinned model can request a wider view or an earlier NAIP acquisition of the same feature. It sees up to three views over at most three calls per candidate, with two candidates in flight. Repeated review requests use the session cache. Expand the evidence in a property card to inspect the reason and any extra photo it used. The suggested order preserves the detector's order within each verdict. Only the operator's **Confirm pool** adds an address to the shortlist.

A confirmed property opens a cleaning estimate. To plan an installation, choose **Select a yard on the map** on the latest completed search and click an open spot. Pool Shark checks for one addressed residential parcel, shows its aerial photo and dims neighboring ground. Position and size a pool footprint against the native image scale. Every touched pixel must be marked as covered and within the parcel at pixel-center resolution. This concept requires a site visit to assess actual building space, access and price.

The pin's verified state selects a West, Midwest, South or Northeast rate card. Enter your business's USD prices, labor hours and equipment days. A blank price remains unpriced. Drafts snapshot the rates, stay in the same browser and can be downloaded as printable HTML after review. Save the downloadable file for use after the host stops. Pool Shark never contacts the property or chooses recipients.

### Compare the first 20

Pick an area with more than 20 returned candidates. Prepare a private evidence packet, label the anonymous center features in filename order, then run vision in the app. Have a reviewer work without the detector ranks or model decisions. Keep inconclusive photos marked uncertain. The score command verifies the run, raster digest and ordered candidates before comparing the first 20 in each ranking. Neither command starts paid checks.

```sh
npm --prefix agents/pool-shark run vision:compare -- prepare "$SEARCH_URL"
npm --prefix agents/pool-shark run vision:compare -- score "$SEARCH_URL" "$PRIVATE_FOLDER"
```

## Map and data sources

- The initial map renders the OpenFreeMap Liberty vector style using MapLibre and Leaflet, with street and neighborhood detail. The aerial display uses USGS National Map imagery. [OpenFreeMap](https://openfreemap.org/) · [USGS imagery service](https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer)
- Address matching runs through the same-origin Census geocoder adapter when the operator explicitly submits a search. Returned locations are approximate. [Census documentation](https://geocoding.geo.census.gov/geocoder/Geocoding_Services_API.html)
- Census identifies the county for the pin and checks which jurisdiction contains the search area. A search crossing a county line may need a smaller radius. The Florida statewide source can cover more than one Florida county. [Census TIGERweb](https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/State_County/MapServer)
- Pool Shark first tries the regional sources it already understands in Orange County and Florida. Elsewhere, or when a regional source cannot supply usable records, it searches the ArcGIS public catalog for authoritative parcel inventories. It checks the publisher and geographic coverage, inspects the layer fields and queries the actual records for parcel boundaries, site addresses and single-family use. The catalog adapter supports qualifying ArcGIS-hosted services and specific state-operated endpoints in North Carolina, Colorado and Virginia. [ArcGIS content status](https://developers.arcgis.com/rest/users-groups-and-items/set-content-status/) · [Orange County parcels](https://data-ocpw.opendata.arcgis.com/datasets/e2c8332606da4e51ad941cacfd2c24ed_0/explore) · [SCAG land use](https://maps.scag.ca.gov/scaggis/rest/services/LDX/Existinglanduse_poly_OR/MapServer) · [Florida statewide cadastral parcels](https://www.arcgis.com/home/item.html?id=ef1bbf99e19647d0b240dac063c0fdd8)
- Once a catalog source works, Pool Shark remembers its public item ID by county and rechecks it on the next search. The default directory is `~/.cache/pool-shark/parcel-sources`. Set `POOL_SHARK_SOURCE_CACHE` to choose a different directory. This cache stores no addresses, imagery or search results.
- If Florida’s statewide layer is unavailable, a search area wholly inside Orange County, Florida can use the county appraiser’s parcel layer and its documented single-family use codes. [Orange County Property Appraiser parcel service](https://vgispublic.ocpafl.org/server/rest/services/DynamicForJs/OCPA/MapServer/4) · [Property use codes](https://ocpaweb.ocpafl.org/codetables)
- Pool Shark analyzes USDA NAIP aerial images at their native pixel size. It looks for recent imagery that covers the whole search circle and can try an older compatible year if the newest usable grid has missing data. Each candidate photo is cropped from the pixels actually searched. The separate map display can show a different image date. When detailed USGS tiles are missing, the map enlarges available neighborhood tiles. The candidate and yard photos keep their original survey resolution. [NAIP](https://registry.opendata.aws/naip/) · [Planetary Computer](https://planetarycomputer.microsoft.com/docs/)

You can try a pin anywhere in the U.S. Coverage depends on what the local publisher makes available and whether the imagery is usable. The agent can recognize new locations with compatible data. It cannot interpret every assessor’s land-use codes, access private records or join arbitrary county websites. A coverage message explains which step stopped. A completed search with zero candidates means the detector found no qualifying matches among the records and imagery it could check.

Set `VITE_POOL_SHARK_STREET_STYLE`, `VITE_POOL_SHARK_STREET_TILES` or `VITE_POOL_SHARK_AERIAL_TILES` to use a custom display provider. Custom street and aerial providers require the corresponding plain-text `VITE_POOL_SHARK_STREET_ATTRIBUTION` or `VITE_POOL_SHARK_AERIAL_ATTRIBUTION`. Verify permitted use and attribution before changing sources. Campaign drafts are saved in browser local storage.

## Framework integration

- `src/campaign.ts` and `src/discovery.ts` own the campaign and discovery contracts.
- `server/geocode.ts` resolves operator-entered addresses. `server/properties.ts` selects the jurisdiction and preferred sources, `server/parcel-catalog.ts` discovers parcel layers, and `server/imagery.ts` selects compatible image grids. `server/discovery-data.ts` reads the pixels, detects water shapes and joins candidates to parcels. The preparation phase occurs before admission so the shared report deadline remains intact.
- `host/application.ts` defines the versioned application report, binding the prepared imagery digest and selected area to the scoped run. `host/jobs.ts` connects the map controls to submission, delivery, persisted reports and exact image crops. Each operator decision is checked against the current scoped report, the property and the analyzed imagery. The host keeps decisions with the corresponding crops for its lifetime, separate from the framework report. The CSV download reads the current confirmed decisions again.
- `host/local.ts` composes the local framework host. It uses controlled scheduling and disposable storage. A native Temporal deployment and durable source-image storage are future integration work.

See the [multiple-agent developer guide](../../docs/developers/multiple-agents.md) for reusable application patterns.

## Verify

```sh
cd agents/pool-shark
npx --no-install playwright install chromium
npm run typecheck
npm test
npm run build
npm run test:host
npm run test:browser
```

The host check needs the root and runtime dependencies and local PostgreSQL tools. It loads the compiled map and verifies a local API error without searching a property. The browser check builds into an isolated temporary directory and uses controlled network responses and synthetic property data. It needs an existing Playwright Chromium installation. The data tests cover jurisdiction selection, publisher and schema validation, cache revalidation, missing or ambiguous records, bounded pagination, imagery fallback, pool detection and evidence crops. The local integrated host exercises the actual report and shared persistence boundary. Live public data availability and detection quality vary by location and imagery year.
