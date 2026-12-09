const config = window.CO2M_CONFIG;

let publicEconomicRegionLayer;
let publicCarbonRegionLayer;
let userEconomicRingLayer;
let userCarbonRingLayer;
let userMaterialLayer;
let view;
let arcgisModules = null;
let projectBenchmarkRows = [];
let residueUpdatesById = new Map();
const RESOURCE_DATA_VERSION = "appendix-j-20261209";
// These geometries are computed site-level breakeven envelopes for Appendix J.
// The original polygon styling and single overview are retained.
// Regenerate only from the project workbook and private master CSV.
// Project-wide polygons remain visible behind user-calculated rings on one map.
let lastScenarioLocation = null;
let lastScenarioAddress = "";
let hasEvaluatedScenario = false;
let scenarioRequestNumber = 0;
let scenarioInputTimer = null;
let popupRequestNumber = 0;
let lastPopupPick = null;
// Legacy field names contain "tons"; new workbook quantities are metric tonnes.


// $80 is the assumed processed-residue selling-price benchmark, not cement's market price.
const RESIDUE_SELLING_PRICE_USD_PER_TONNE = 80.0;
const CEMENT_GWP_KG_CO2E_PER_TON = 850.0;
const TRUCKING_COST_USD_PER_TON_MILE = 0.20;
const TRUCKING_GWP_KG_CO2E_PER_TON_MILE = 0.20;
const CEMENT_REPLACEMENT_RATIO = 1.0;

// Public calculator scale assumptions. The base LCOP/GWP come from the selected
// project material benchmark. The scale factor only adjusts that selected benchmark.
const PUBLIC_REFERENCE_TONS_PER_YEAR = 100000;
const PUBLIC_MIN_SCALE_FACTOR = 0.80;
const PUBLIC_MAX_SCALE_FACTOR = 1.75;

const WORLD_GEOCODE_URL =
  "https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer";

const FALLBACK_MATERIAL_OPTIONS = [
  "Dry Scrubber Ash",
  "Fly Ash",
  "Bottom Ash",
  "Boiler Slag",
  "Cement Kiln Dust",
  "Biomass Ash",
  "Steel Slag",
  "Spent Lime",
  "Stoker Boiler Ash",
  "Other"
];

function formatNumber(value) {
  if (value === null || value === undefined || value === "") return "--";
  const num = Number(value);
  if (Number.isNaN(num)) return value;
  return Math.round(num).toLocaleString();
}

function formatCompactTons(value) {
  if (value === null || value === undefined || value === "") return "--";

  const num = Number(value);

  if (Number.isNaN(num)) return "--";

  if (num >= 1_000_000) {
    return `${(num / 1_000_000).toFixed(1).replace(".0", "")} M`;
  }

  if (num >= 1_000) {
    return `${Math.round(num / 1_000)} K`;
  }

  return `${Math.round(num)}`;
}

function formatPublicUptake(value) {
  if (value === null || value === undefined || value === "") return "--";

  const num = Number(value);

  if (Number.isNaN(num)) return "--";

  return `${num.toFixed(1).replace(".0", "")} wt%`;
}

function formatPublicScore(value) {
  if (value === null || value === undefined || value === "") return "--";

  const num = Number(value);

  if (Number.isNaN(num)) return "--";

  return Math.round(num);
}

function formatMillionTons(value) {
  if (value === null || value === undefined || value === "") return "--";
  const num = Number(value);
  if (Number.isNaN(num)) return "--";
  const million = num / 1_000_000;
  if (million >= 1) return `${Math.round(million)} M t/yr`;
  return `${million.toFixed(1)} M t/yr`;
}

function formatRounded(value, places = 0) {
  if (value === null || value === undefined || value === "") return "--";
  const num = Number(value);
  if (Number.isNaN(num)) return value;
  const rounded = Number(num.toFixed(places));
  return rounded.toLocaleString(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits: places
  });
}

function getNumberInput(id) {
  const element = document.getElementById(id);
  if (!element) return 0;
  const value = Number(element.value);
  if (Number.isNaN(value)) return 0;
  return value;
}

function normalizeText(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/\(.*?\)/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function cleanMaterialName(value) {
  return String(value || "--")
    .replace(/\s*\(C-fines\)\s*/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function showMapError(message, error) {
  console.error(message, error);
  const viewDiv = document.getElementById("viewDiv");
  if (viewDiv) {
    viewDiv.innerHTML = `
      <div style="padding: 22px; background: white; border: 1px solid #d8d8d8;">
        <h2 style="border-bottom: 3px solid #009A44;">Map failed to load</h2>
        <p>${message}</p>
        <p><strong>Check:</strong> ArcGIS layer URL, public sharing settings, field names, and browser console.</p>
        <pre style="white-space: pre-wrap; background: #f4f4f4; padding: 10px;">${error?.message || error}</pre>
      </div>
    `;
  }
}


// Keep revised workbook quantities separate from the hosted ArcGIS benchmarks.
// A missing or mismatched update fails visibly rather than showing stale values.
async function loadResidueUpdates() {
  const response = await fetch(`data/residue-updates.json?v=${RESOURCE_DATA_VERSION}`, { cache: "no-store" });
  if (!response.ok) throw new Error(`Could not load residue updates: HTTP ${response.status}`);
  const payload = await response.json();
  if (payload.data_version !== RESOURCE_DATA_VERSION || !Array.isArray(payload.rows) || payload.rows.length !== 16) {
    throw new Error("Residue update version or sample count does not match this application.");
  }
  const next = new Map();
  const numbers = new Set();
  for (const row of payload.rows) {
    const id = String(row.sample_id || "").trim();
    const fields = ["annual_residue_tons", "best_co2_uptake_wt_pct", "co2_potential_tpy"];
    if (!id || next.has(id) || fields.some((key) => !Number.isFinite(row[key]) || row[key] < 0)) {
      throw new Error("Invalid or duplicate sample in residue-updates.json.");
    }
    if (!Number.isInteger(row.sample_number) || row.sample_number < 1 || row.sample_number > 16 || numbers.has(row.sample_number)) {
      throw new Error("Workbook sample numbers must be unique integers from 1 to 16.");
    }
    if (row.best_co2_uptake_wt_pct > 100 || row.annual_residue_tons <= 0) {
      throw new Error(`Invalid quantity or uptake for sample ${row.sample_number}.`);
    }
    const expected = row.annual_residue_tons * row.best_co2_uptake_wt_pct / 100;
    if (Math.abs(row.co2_potential_tpy - expected) > 0.001) {
      throw new Error(`CO2 potential does not match quantity times uptake for sample ${row.sample_number}.`);
    }
    next.set(id, row);
    numbers.add(row.sample_number);
  }
  residueUpdatesById = next;
}

function applyResidueUpdates(features) {
  if (features.length !== residueUpdatesById.size) {
    throw new Error("The ArcGIS sample count does not match the 16 workbook updates. Check the layer before publishing.");
  }
  const seen = new Set();
  return features.map((feature) => {
    const a = feature.attributes;
    const id = String(a.sample_id || "").trim();
    const update = residueUpdatesById.get(id);
    if (!update || seen.has(id)) {
      throw new Error(`Missing, unknown, or duplicate ArcGIS sample_id: ${id || "(blank)"}`);
    }
    seen.add(id);
    return {
      ...a,
      annual_residue_tons: update.annual_residue_tons,
      best_co2_uptake_wt_pct: update.best_co2_uptake_wt_pct,
      co2_potential_tpy: update.co2_potential_tpy,
      source_sample_number: update.sample_number
    };
  });
}

function formatKilotonnes(value, decimalPlaces = 2) {
  if (value === null || value === undefined || value === "") return "--";
  const tonnes = Number(value);
  if (!Number.isFinite(tonnes)) return "--";
  return (tonnes / 1000).toLocaleString("en-US", { maximumFractionDigits: decimalPlaces });
}

function getAvailableTonnes() {
  const amount = getNumberInput("availableTons");
  const unit = document.getElementById("availableUnit")?.value || "t";
  if (unit !== "t" && unit !== "kt") throw new Error("Choose tonnes/year or kt/year.");
  return amount * (unit === "kt" ? 1000 : 1);
}

async function loadSummaryCards() {
  const response = await fetch(`data/summary.json?v=${RESOURCE_DATA_VERSION}`, { cache: "no-store" });
  if (!response.ok) throw new Error(`Could not load summary.json: HTTP ${response.status}`);
  const summary = await response.json();
  if (summary.data_version !== RESOURCE_DATA_VERSION) {
    throw new Error("Summary and application versions do not match. Deploy all five update files together.");
  }
  const rows = Array.from(residueUpdatesById.values());
  const totalResidue = rows.reduce((sum, row) => sum + row.annual_residue_tons, 0);
  const totalCO2 = rows.reduce((sum, row) => sum + row.co2_potential_tpy, 0);
  if (summary.residue_sample_count !== rows.length ||
      Math.abs(totalResidue - summary.total_annual_residue_tons) > 0.001 ||
      Math.abs(totalCO2 - summary.total_co2_potential_tpy) > 0.001 ||
      !Number.isFinite(summary.display_total_residue_mtpy) ||
      !Number.isFinite(summary.display_total_co2_mtpy)) {
    throw new Error("The summary totals do not match the workbook sample updates.");
  }
  document.getElementById("sampleCount").textContent = summary.residue_sample_count;
  document.getElementById("mappableResidues").textContent = summary.residue_mappable_count;
  const residueCard = document.getElementById("totalResidue");
  const co2Card = document.getElementById("totalCO2Potential");
  residueCard.textContent = `${summary.display_total_residue_mtpy.toFixed(1)} Mt/yr`;
  co2Card.textContent = `${summary.display_total_co2_mtpy.toFixed(1)} Mt/yr`;
  residueCard.title = `Sum of workbook sample rows: ${formatNumber(totalResidue)} tonnes/year (${(totalResidue / 1e6).toFixed(5).replace(/0+$/, "")} Mt/yr). Headline rounded to one decimal.`;
  co2Card.title = `Sum of workbook sample rows: ${formatNumber(totalCO2)} tonnes CO2/year (${(totalCO2 / 1e6).toFixed(5)} Mt/yr). Headline rounded to one decimal.`;
  populateSelect("userMaterialType", summary.material_classes || []);
  addOptionIfMissing("userMaterialType", "Other", "Other");
}

function populateSelect(selectId, values) {
  const select = document.getElementById(selectId);
  if (!select) return;
  const existingValues = new Set(Array.from(select.options).map((option) => option.value));
  values.forEach((value) => {
    if (!value || value === "All" || existingValues.has(value)) return;
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value;
    select.appendChild(option);
    existingValues.add(value);
  });
}

function addOptionIfMissing(selectId, value, label) {
  const select = document.getElementById(selectId);
  if (!select) return;
  const exists = Array.from(select.options).some((option) => option.value === value);
  if (!exists) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    select.appendChild(option);
  }
}

function createLayers(GraphicsLayer) {
  publicEconomicRegionLayer = new GraphicsLayer({
    title: "Project Economic Screening Region",
    visible: true
  });
  publicCarbonRegionLayer = new GraphicsLayer({
    title: "Project Carbon Screening Region",
    visible: true
  });
  userEconomicRingLayer = new GraphicsLayer({title: "My material: economic breakeven", visible: true});
  userCarbonRingLayer = new GraphicsLayer({title: "My material: carbon breakeven", visible: true});
  userMaterialLayer = new GraphicsLayer({title: "My material: location", visible: true});
}

// Model-generated generalized envelopes, not the old fixed geographic shapes.
// Source: 2026-11-17 Appendix J "Add to Link" quantities and uptake, paired
// with project sample LCOP/GWP/location from the residue master v4 file.
// There are 13 eligible samples. Three lack LCOP/GWP or have zero CO2 uptake.
// Economic polygon retains its original generalized envelope. Carbon coverage
// is the union of 13 quantity-adjusted WGS84 disks, clipped at Web Mercator
// display limits and split at the antimeridian. No road routing is implied.
const PROJECT_REGION_ASSUMPTIONS = Object.freeze({
  datasetVersion: "appendix-j-20261209",
  eligibleSamples: 13,
  residueSellingPrice: 80,
  cementGwp: 850,
  truckingGwp: 0.20,
  method: "Original economic envelope; carbon union of 13 quantity-adjusted WGS84 geodesic disks (screening only, not road routing)."
});

// Model explanations are shared by project overview polygons and user-specific rings.
// The $80 benchmark is a selling-price assumption, while ~$160 is a market comparison only.
const ECONOMIC_RING_EXPLANATION_HTML =
  `<p>Ring shows how far each processed residue can be trucked before it loses its cost advantage over cement.</p>
   <p><strong>Economic radius</strong> = ($80/tonne residue selling price − processing cost) ÷ $0.20 per tonne-mile.</p>
   <p>The $80/tonne value is an assumed price: about half the 2024-2026 cement price of ~$160/tonne, so the substitute stays competitive, and slightly above the levelized cost of production (LCOP). The margin is realistic rather than optimistic.</p>`;
const CARBON_RING_EXPLANATION_HTML =
  `<p>Ring shows how far each processed residue can be trucked before it loses its carbon advantage over cement.</p>
   <p><strong>Carbon radius</strong> = max(0, (850 kg CO2e/tonne cement reference − adjusted processing emissions for residue) ÷ 0.20 kg CO2e per tonne-mile).</p>
   <p>Distances are geodesic screening radii, not practical trucking routes. The map is clipped at Web Mercator latitude limits; zoom out to see distant boundaries.</p>`;

function buildPublicProjectRegions(Graphic) {
  if (PROJECT_REGION_ASSUMPTIONS.datasetVersion !== RESOURCE_DATA_VERSION ||
      PROJECT_REGION_ASSUMPTIONS.residueSellingPrice !== RESIDUE_SELLING_PRICE_USD_PER_TONNE ||
      PROJECT_REGION_ASSUMPTIONS.cementGwp !== CEMENT_GWP_KG_CO2E_PER_TON ||
      PROJECT_REGION_ASSUMPTIONS.truckingGwp !== TRUCKING_GWP_KG_CO2E_PER_TON_MILE) {
    throw new Error("Project-region model and calculator assumptions disagree. Rebuild the regions.");
  }
  const economicRegion = {
    type: "polygon", rings: [
    [
      [-82.42236, 43.21828], [-89.14574, 50.55304], [-93.22242, 52.01677], [-104.00103, 51.82290], [-106.76862, 50.71234],
      [-108.45340, 48.87921], [-108.73457, 46.79269], [-104.77176, 38.55058], [-98.66092, 33.12370], [-96.82188, 32.41867],
      [-94.81676, 32.41547], [-89.41624, 34.34780], [-83.07687, 39.44275], [-82.19787, 41.17293], [-82.42236, 43.21828]
    ]
    ], spatialReference: {wkid:4326}
  };
  // Recomputed offline from the 13 eligible site benchmarks; no site coordinates published.
  const carbonRegion = {
    type: "polygon", rings: [
    [
      [-6365230.51,-1371425.15], [-6517884.39,-1478567.96], [-6641811.49,-1561985.26], [-6767562.08,-1643445.97],
      [-6895141.29,-1722878.79], [-7024550.03,-1800209.62], [-7155784.72,-1875361.77], [-7288836.99,-1948256.18],
      [-7423693.4,-2018811.78], [-7560335.19,-2086945.75], [-7698738.0,-2152573.88], [-7838871.68,-2215611.0],
      [-7980700.06,-2275971.36], [-8124180.77,-2333569.12], [-8269265.15,-2388318.84], [-8415898.13,-2440135.97],
      [-8539231.05,-2481016.75], [-8688538.69,-2527243.14], [-8839203.94,-2570307.19], [-8991147.25,-2610133.02],
      [-9118681.36,-2640795.34], [-9272741.1,-2674499.88], [-9427821.23,-2704772.95], [-9583820.31,-2731555.74],
      [-9714444.99,-2751170.08], [-9871849.66,-2771420.69], [-10029861.25,-2788047.16], [-10188362.51,-2801015.12],
      [-10320734.47,-2809007.32], [-10479820.36,-2815203.16], [-10639051.07,-2817683.55], [-10771764.44,-2816908.3],
      [-10930938.22,-2812569.04], [-11063430.43,-2806118.42], [-11222131.69,-2794990.32], [-11380402.95,-2780189.26],
      [-11538125.53,-2761745.98], [-11669058.37,-2743621.46], [-11825477.36,-2718604.09], [-11981029.96,-2690069.15],
      [-12135612.25,-2658072.66], [-12263618.14,-2628808.87], [-12416168.74,-2590629.49], [-12567483.35,-2549175.28],
      [-12717479.36,-2504520.37], [-12841413.42,-2464918.78], [-12988798.03,-2414599.21], [-13134664.0,-2361305.29],
      [-13278953.03,-2305120.92], [-13397951.67,-2256153.96], [-13539219.55,-2194891.81], [-13678779.99,-2130981.51],
      [-13816598.86,-2064508.67], [-13952647.94,-1995558.2], [-14086904.79,-1924213.87], [-14219352.43,-1850557.96],
      [-14349979.16,-1774670.92], [-14478778.23,-1696631.03], [-14605747.58,-1616514.14], [-14730889.58,-1534393.45],
      [-14874587.83,-1436147.06], [-14995797.78,-1349921.97], [-15115213.54,-1261905.12], [-15232852.68,-1172156.71],
      [-15367880.38,-1065337.28], [-15462885.74,-987688.81], [-15575328.4,-893072.35], [-15667746.32,-813058.06],
      [-15777132.24,-715677.35], [-15867045.36,-633417.32], [-15973479.14,-533405.37], [-16060978.68,-449001.22],
      [-16164574.14,-346468.94], [-16249758.18,-260003.94], [-16350636.4,-155040.34], [-16450085.58,-48780.35],
      [-16548144.19,58759.42], [-16644851.28,167565.82], [-16740246.45,277629.05], [-16834369.73,388942.7],
      [-16920049.72,492676.18], [-17103924.7,634239.87], [-17294749.75,786695.63], [-17483423.49,942991.69],
      [-17688666.68,1119297.0], [-17873344.06,1283523.42], [-18074611.02,1468500.46], [-18274155.42,1658018.07],
      [-18490191.27,1869979.68], [-18633435.95,2014344.63], [-18794008.15,2179721.62], [-18954135.55,2348291.73],
      [-19114000.97,2520120.27], [-19291655.35,2717076.5], [-19469309.72,2914032.73], [-19753409.03,3244355.45],
      [-20037508.34,3574678.18], [-20037508.34,4073551.82], [-20037508.34,4572425.46], [-20037508.34,5071299.1],
      [-20037508.34,5570172.74], [-20037508.34,6069046.38], [-20037508.34,6567920.03], [-20037508.34,7066793.67],
      [-20037508.34,7565667.31], [-20037508.34,8064540.95], [-20037508.34,8563414.59], [-20037508.34,9062288.23],
      [-20037508.34,9561161.87], [-20037508.34,10060035.52], [-20037508.34,10558909.16], [-20037508.34,11057782.8],
      [-20037508.34,11556656.44], [-20037508.34,12055530.08], [-20037508.34,12554403.72], [-20037508.34,13053277.36],
      [-20037508.34,13552151.0], [-20037508.34,14051024.65], [-20037508.34,14549898.29], [-20037508.34,15048771.93],
      [-20037508.34,15547645.57], [-20037508.34,16046519.21], [-20037508.34,16545392.85], [-20037508.34,17044266.49],
      [-20037508.34,17543140.14], [-20037508.34,18042013.78], [-20037508.34,18540887.42], [-20037508.34,19039761.06],
      [-20037508.34,19538634.7], [-20037508.34,20037508.34], [-19542755.05,20037508.34], [-19048001.76,20037508.34],
      [-18553248.47,20037508.34], [-18058495.17,20037508.34], [-17563741.88,20037508.34], [-17068988.59,20037508.34],
      [-16574235.3,20037508.34], [-16079482.0,20037508.34], [-15584728.71,20037508.34], [-15089975.42,20037508.34],
      [-14595222.13,20037508.34], [-14100468.83,20037508.34], [-13605715.54,20037508.34], [-13110962.25,20037508.34],
      [-12616208.96,20037508.34], [-12121455.66,20037508.34], [-11626702.37,20037508.34], [-11131949.08,20037508.34],
      [-10637195.79,20037508.34], [-10142442.49,20037508.34], [-9647689.2,20037508.34], [-9152935.91,20037508.34],
      [-8658182.62,20037508.34], [-8163429.32,20037508.34], [-7668676.03,20037508.34], [-7173922.74,20037508.34],
      [-6679169.45,20037508.34], [-6184416.16,20037508.34], [-5689662.86,20037508.34], [-5194909.57,20037508.34],
      [-4700156.28,20037508.34], [-4205402.99,20037508.34], [-3710649.69,20037508.34], [-3215896.4,20037508.34],
      [-2721143.11,20037508.34], [-2226389.82,20037508.34], [-1731636.52,20037508.34], [-1236883.23,20037508.34],
      [-742129.94,20037508.34], [-247376.65,20037508.34], [247376.65,20037508.34], [742129.94,20037508.34],
      [1236883.23,20037508.34], [1731636.52,20037508.34], [2226389.82,20037508.34], [2721143.11,20037508.34],
      [3215896.4,20037508.34], [3710649.69,20037508.34], [4205402.99,20037508.34], [4700156.28,20037508.34],
      [5194909.57,20037508.34], [5689662.86,20037508.34], [6184416.16,20037508.34], [6679169.45,20037508.34],
      [7173922.74,20037508.34], [7668676.03,20037508.34], [8163429.32,20037508.34], [8658182.62,20037508.34],
      [9152935.91,20037508.34], [9647689.2,20037508.34], [10142442.49,20037508.34], [10637195.79,20037508.34],
      [11131949.08,20037508.34], [11626702.37,20037508.34], [12121455.66,20037508.34], [12616208.96,20037508.34],
      [13110962.25,20037508.34], [13605715.54,20037508.34], [14100468.83,20037508.34], [14595222.13,20037508.34],
      [15089975.42,20037508.34], [15584728.71,20037508.34], [16079482.0,20037508.34], [16574235.3,20037508.34],
      [17068988.59,20037508.34], [17563741.88,20037508.34], [18058495.17,20037508.34], [18553248.47,20037508.34],
      [19048001.76,20037508.34], [19542755.05,20037508.34], [20037508.34,20037508.34], [20037508.34,19538634.7],
      [20037508.34,19039761.06], [20037508.34,18540887.42], [20037508.34,18042013.78], [20037508.34,17543140.14],
      [20037508.34,17044266.49], [20037508.34,16545392.85], [20037508.34,16046519.21], [20037508.34,15547645.57],
      [20037508.34,15048771.93], [20037508.34,14549898.29], [20037508.34,14051024.65], [20037508.34,13552151.0],
      [20037508.34,13053277.36], [20037508.34,12554403.72], [20037508.34,12055530.08], [20037508.34,11556656.44],
      [20037508.34,11057782.8], [20037508.34,10558909.16], [20037508.34,10060035.52], [20037508.34,9561161.87],
      [20037508.34,9062288.23], [20037508.34,8563414.59], [20037508.34,8064540.95], [20037508.34,7565667.31],
      [20037508.34,7066793.67], [20037508.34,6567920.03], [20037508.34,6069046.38], [20037508.34,5570172.74],
      [20037508.34,5071299.1], [20037508.34,4572425.46], [20037508.34,4073551.82], [20037508.34,3574678.18],
      [19757986.33,3911211.74], [19535234.3,4183659.06], [19327470.03,4440471.31], [19135005.09,4680119.45],
      [18938501.76,4925957.95], [18757642.35,5152761.19], [18572423.48,5385065.55], [18403636.04,5596373.26],
      [18230453.83,5812393.83], [18052354.9,6033301.55], [17892031.87,6230739.64], [17727075.05,6432161.18],
      [17557015.0,6637669.47], [17406797.6,6817142.69], [17225851.36,7030474.57], [17065430.74,7216755.86],
      [16899648.35,7406222.35], [16728041.99,7598876.48], [16550109.53,7794696.73], [16458602.48,7893779.4],
      [16365306.06,7993631.55], [16270145.0,8094240.87], [16173041.03,8195592.19], [16006661.17,8366108.57],
      [15865123.53,8507849.71], [15685684.62,8680200.44], [15499413.91,8854019.03], [15305855.68,9029079.39],
      [15104534.11,9205105.39], [14937556.39,9346399.36], [14808700.11,9452516.48], [14721009.36,9523278.92],
      [14541191.98,9664706.69], [14402317.98,9770557.96], [14307764.0,9840951.05], [14113780.02,9981133.5],
      [13963901.92,10085565.25], [13861835.69,10154759.69], [13705442.88,10257779.73], [13598945.49,10325863.49],
      [13435782.55,10426945.42], [13324695.53,10493545.17], [13096882.17,10624549.74], [12921022.81,10720600.11],
      [12801379.13,10783442.77], [12556290.0,10905909.49], [12303459.67,11023523.7], [12042942.77,11135581.3],
      [11842587.78,11215538.23], [11706698.79,11266721.74], [11429509.02,11363572.63], [11145398.29,11452438.97],
      [10854810.16,11532577.61], [10558292.92,11603275.21], [10256498.54,11663866.58], [9950177.83,11713753.57],
      [9640171.42,11752423.47], [9327396.54,11779465.85], [9012830.12,11794586.79], [8697488.66,11797619.4],
      [8382406.03,11788530.0], [8068610.29,11767419.34], [7757100.82,11734518.89], [7448827.04,11690182.38],
      [7144669.77,11634873.35], [6845426.12,11569149.47], [6551798.35,11493644.75], [6264386.95,11409050.81],
      [6123171.42,11363572.63], [5914609.88,11291641.75], [5642840.24,11189298.36], [5378524.79,11080292.29],
      [5121839.64,10965366.4], [4996390.44,10905909.49], [4811847.56,10814477.15], [4691238.29,10752147.07],
      [4513939.0,10656791.82], [4340945.65,10559436.59], [4172208.42,10460329.58], [4062050.68,10393400.99],
      [3900260.52,10291886.1], [3742533.06,10189209.43], [3588778.53,10085565.25], [3577682.64,10077901.69],
      [3446675.45,9966284.33], [3270404.65,9811653.25], [3142313.22,9696108.81], [2976740.11,9542792.27],
      [2856295.23,9428462.33], [2738904.97,9314770.49], [2624441.72,9201774.51], [2476164.61,9052280.93],
      [2368058.93,8941090.76], [2262486.2,8830736.72], [2159337.74,8721247.86], [2025397.87,8576649.47],
      [1927507.77,8469265.31], [1800227.75,8327533.33], [1676456.38,8187477.11], [1555993.06,8049112.14],
      [1438648.89,7912445.99], [1324246.02,7777479.46], [1212617.09,7644207.63], [1107450.98,7517273.49],
      [964848.89,7283868.37], [836676.6,7072185.37], [712444.97,6865604.06], [571986.09,6630721.82],
      [435841.95,6402097.39], [284925.48,6148039.69], [138400.33,5901237.27], [-4284.17,5661249.19],
      [-143615.03,5427666.67], [-280025.2,5200111.28], [-430475.64,4950880.95], [-578209.9,4708377.88],
      [-723666.67,4472182.66], [-898925.56,4191509.27], [-1106614.88,3873054.74], [-1314304.2,3554600.22],
      [-1521993.52,3236145.69], [-1799575.67,2835291.43], [-1954046.5,2619462.66], [-2093521.02,2429166.64],
      [-2233618.96,2242461.39], [-2358819.91,2079411.63], [-2516399.49,1879326.82], [-2675390.21,1683260.69],
      [-2819869.98,1510146.21], [-2965825.05,1340133.89], [-3113404.85,1173174.34], [-3246068.02,1027300.06],
      [-3397108.14,866022.92], [-3533066.68,725175.92], [-3705412.26,552446.04], [-3792634.32,467475.25],
      [-3880584.19,383440.52], [-3969282.5,300348.5], [-4058749.33,218207.17], [-4221788.26,72779.15],
      [-4313508.95,-6646.35], [-4406069.16,-85078.62], [-4574847.28,-223706.93], [-4669846.82,-299277.31],
      [-4746494.11,-358974.95], [-4843124.71,-432632.48], [-4921094.7,-490774.15], [-5019399.54,-562452.7],
      [-5098724.48,-618982.53], [-5198740.89,-688608.59], [-5279448.16,-743464.91], [-5381207.03,-810957.85],
      [-5463318.53,-864073.39], [-5629432.9,-967899.73], [-5734541.48,-1031119.77], [-5819343.55,-1080745.3],
      [-5904782.05,-1129508.54], [-5990856.91,-1177393.01], [-6143016.54,-1259025.64], [-6252888.72,-1315604.39],
      [-6365230.51,-1371425.15]
    ]
    ], spatialReference: {wkid:3857}
  };
  publicEconomicRegionLayer.removeAll();
  publicCarbonRegionLayer.removeAll();
  publicEconomicRegionLayer.add(new Graphic({
    geometry: economicRegion,
    symbol: {type:"simple-fill",color:[0,154,68,0.20],
      outline:{color:[0,120,50,0.70],width:1.5}},
    attributes: {region_name:"Project Economic Screening Region"},
    popupTemplate: {title:"{region_name}",
      content:ECONOMIC_RING_EXPLANATION_HTML}
  }));
  publicCarbonRegionLayer.add(new Graphic({
    geometry:carbonRegion,
    symbol: {type:"simple-fill",color:[43,108,176,0.16],
      outline:{color:[43,108,176,0.60],width:1.5}},
    attributes: {region_name:"Project Carbon Screening Region"},
    popupTemplate: {title:"{region_name}",
      content:CARBON_RING_EXPLANATION_HTML +
         "<p>Project region: union of the 13 eligible quantity-adjusted carbon screening areas.</p>"}
  }));
}

async function createMap(modules) {
  const {Map,MapView,GraphicsLayer,Graphic,Legend,Expand,LayerList} = modules;
  createLayers(GraphicsLayer);
  const map = new Map({basemap:"streets-navigation-vector",
    layers:[publicEconomicRegionLayer,publicCarbonRegionLayer,
      userEconomicRingLayer,userCarbonRingLayer,userMaterialLayer]});
  view = new MapView({container:"viewDiv",map,center:[-96.5,45.5],zoom:4,
    popupEnabled:false,popup:{visibleElements:{featureNavigation:false}}});
  const legendExpand = new Expand({view,content:new Legend({view}),expanded:false});
  const layerExpand = new Expand({view,content:new LayerList({view}),expanded:false});
  view.ui.add(layerExpand,"top-right");
  view.ui.add(legendExpand,"bottom-left");
  await view.when();
  buildPublicProjectRegions(Graphic);
  attachMapPopupInteraction();
  await fitProjectRegions();
}

function userScenarioLayers() {
  return [userEconomicRingLayer,userCarbonRingLayer,userMaterialLayer].filter(Boolean);
}

function scenarioGraphics() {
  return userScenarioLayers().flatMap(layer => layer.graphics.toArray());
}

function closeMapPopup() {
  // Also invalidate any hit test that began before a recalculation or newer click.
  popupRequestNumber += 1;
  if (view) view.closePopup();
}

// Drawn ArcGIS polygons have transparent overlapping interiors. A single regular
// hit test cannot infer which colored outline the visitor clicked; ArcGIS would
// otherwise show the distracting "1 of 2" feature-navigation menu. Determine
// the nearest VISIBLE ring boundary in SCREEN pixels and open exactly one popup.
// Repeated clicks at the same position cycle only when outlines truly coincide.
function distanceToSegmentPixels(px,py,ax,ay,bx,by) {
  const dx=bx-ax, dy=by-ay;
  const t=(dx*dx+dy*dy) > 0
    ? Math.max(0,Math.min(1,((px-ax)*dx+(py-ay)*dy)/(dx*dx+dy*dy))) : 0;
  return Math.hypot(px-(ax+t*dx),py-(ay+t*dy));
}

function boundaryDistancePixels(graphic,event) {
  if (!view || !arcgisModules?.Point || !Number.isFinite(event.x) || !Number.isFinite(event.y))
    return Infinity;
  const geometry=graphic.geometry;
  if (!geometry || !Array.isArray(geometry.rings)) return Infinity;
  let best=Infinity;
  for (const ring of geometry.rings) {
    if (!Array.isArray(ring) || ring.length < 2) continue;
    let previous=null;
    const coordinates=ring[0][0] === ring[ring.length-1][0] && ring[0][1] === ring[ring.length-1][1]
      ? ring : [...ring,ring[0]];
    for (const coordinate of coordinates) {
      let point=null;
      try {
        // Geometry may be WGS84 (project polygons) or Web Mercator (geodesic circles).
        // ArcGIS handles both with its own spatial-reference-aware toScreen method.
        point=view.toScreen(new arcgisModules.Point({x:coordinate[0],y:coordinate[1],
          spatialReference:geometry.spatialReference}));
      } catch (_error) { continue; }
      if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
        previous=null;continue;
      }
      if (previous) best=Math.min(best,
        distanceToSegmentPixels(event.x,event.y,previous.x,previous.y,point.x,point.y));
      previous=point;
    }
  }
  return best;
}

function popupGraphicPriority(graphic) {
  const contains=layer=>layer?.graphics?.toArray().includes(graphic);
  if (contains(userMaterialLayer)) return 0;
  if (contains(userEconomicRingLayer)) return 1;
  if (contains(userCarbonRingLayer)) return 2;
  if (contains(publicEconomicRegionLayer)) return 3;
  return 4;
}

function pickSinglePopupGraphic(graphics,event) {
  const sorted=graphics.map(graphic=>({graphic,
    distance:graphic.geometry?.type==='point'?-1:boundaryDistancePixels(graphic,event),
    priority:popupGraphicPriority(graphic)}))
    .sort((a,b)=>a.distance-b.distance || a.priority-b.priority);
  if (!sorted.length) return null;
  const first=sorted[0];
  // At normal zoom one colored boundary is closest. Only coincident edges
  // qualify for repeat-click cycling; unrelated interior fills do not.
  const tied=Number.isFinite(first.distance)
    ? sorted.filter(entry=>Math.abs(entry.distance-first.distance)<1.5)
    : sorted.filter(entry=>entry.distance===first.distance);
  let chosen=first.graphic;
  const now=Date.now();
  if (tied.length>1 && lastPopupPick && Number.isFinite(event.x) &&
      Math.hypot(event.x-lastPopupPick.x,event.y-lastPopupPick.y)<8 &&
      now-lastPopupPick.at<3500) {
    const previous=tied.findIndex(entry=>entry.graphic===lastPopupPick.graphic);
    if (previous>=0) chosen=tied[(previous+1)%tied.length].graphic;
  }
  lastPopupPick={graphic:chosen,x:event.x,y:event.y,at:now};
  return chosen;
}

function attachMapPopupInteraction() {
  view.on('click',async(event)=>{
    const requestNumber=++popupRequestNumber;
    const layers=[publicEconomicRegionLayer,publicCarbonRegionLayer,
      userEconomicRingLayer,userCarbonRingLayer,userMaterialLayer]
      .filter(layer=>layer?.visible && layer.graphics.length>0);
    const permitted=new Set(layers.flatMap(layer=>layer.graphics.toArray()));
    try {
      const hit=await view.hitTest(event,{include:layers});
      if (requestNumber!==popupRequestNumber) return;
      const seen=new Set();
      const graphics=[];
      for (const result of hit.results||[]) {
        const graphic=result.type==='graphic'?result.graphic:null;
        if (!graphic?.popupTemplate || seen.has(graphic) || !permitted.has(graphic))
          continue;
        seen.add(graphic);
        graphics.push(graphic);
      }
      const chosen=pickSinglePopupGraphic(graphics,event);
      if (!chosen) {view.closePopup();return;}
      // EXACTLY one feature: no "1 of 2" menu or additional selection controls.
      await view.openPopup({features:[chosen],location:event.mapPoint,featureMenuOpen:false});
    } catch(error) {
      if(requestNumber===popupRequestNumber) console.warn('Could not open map ring popup',error);
    }
  });
}

async function fitProjectRegions() {
  if (!view || !publicEconomicRegionLayer) return;
  try {
    // Preserve a useful regional opening view; the new carbon coverage is near-continental/global.
    const graphics = publicEconomicRegionLayer.graphics.toArray();
    if (graphics.length) {
      await view.goTo({target:graphics,padding:{top:30,right:30,bottom:30,left:30}});
    }
  } catch (error) {
    console.warn("Could not fit calculated project overview",error);
  }
}

function quantityRating(tonnes) {
  return tonnes >= 500000 ? 5 : tonnes >= 200000 ? 4 : tonnes >= 50000 ? 3 : tonnes >= 10000 ? 2 : 1;
}

function uptakeRating(wtPct) {
  return wtPct >= 20 ? 5 : wtPct >= 10 ? 4 : wtPct >= 5 ? 3 : wtPct >= 2 ? 2 : 1;
}

function classifyScore(score) {
  return score >= 80 ? "High" : score >= 60 ? "Medium" : "Low";
}

async function loadProjectBenchmarkRows() {
  const response = await fetch(`data/material-benchmarks.json?v=${RESOURCE_DATA_VERSION}`, {cache:"no-store"});
  if (!response.ok) throw new Error(`Could not load local material benchmarks: HTTP ${response.status}`);
  const payload = await response.json();
  if (payload.data_version !== RESOURCE_DATA_VERSION || !Array.isArray(payload.rows) || payload.rows.length !== 16) {
    throw new Error("Material benchmark data version or count is incorrect");
  }
  const matched = new Set();
  projectBenchmarkRows = payload.rows.map((row) => {
    const sid = String(row.sample_id || "").trim();
    const updated = residueUpdatesById.get(sid);
    if (!sid || !updated || matched.has(sid) || ![3,5].includes(row.confidence_score)) {
      throw new Error(`Missing, duplicated, or invalid benchmark for sample ${sid}`);
    }
    matched.add(sid);
    const q = quantityRating(updated.annual_residue_tons);
    const u = uptakeRating(updated.best_co2_uptake_wt_pct);
    const score = 4*q + 5*u + 2*row.confidence_score + 27;
    const safeNumber = (value) => value === null || value === undefined ? NaN : Number(value);
    const lcop = safeNumber(row.lcop_usd_per_tonne);
    const processingGwp = safeNumber(row.processing_gwp_kg_co2e_per_tonne);
    return {
      sampleId:sid,sampleNumber:updated.sample_number,
      material:cleanMaterialName(row.material),materialRaw:row.material,
      materialClass:cleanMaterialName(row.material_class),
      annualResidueTons:updated.annual_residue_tons,
      bestCo2UptakeWtPct:updated.best_co2_uptake_wt_pct,
      co2PotentialTpy:updated.co2_potential_tpy,
      priorityClass:classifyScore(score),overallPriorityScore:score,
      quantityRating:q,uptakeRating:u,
      lcop:Number.isFinite(lcop) && lcop > 0 ? lcop : NaN,
      processingGwp:Number.isFinite(processingGwp) && processingGwp > 0 ? processingGwp : NaN
    };
  }).sort((a,b) => b.overallPriorityScore - a.overallPriorityScore || a.sampleNumber - b.sampleNumber);
  if (matched.size !== 16) throw new Error("Not all 16 material benchmarks were matched");
  populateMaterialDropdownFromProjectRows();
}

function populateMaterialDropdownFromProjectRows() {
  const select = document.getElementById("userMaterialType");
  if (!select) return;

  const currentValue = select.value;
  select.innerHTML = `<option value="">Select material type</option>`;

  const uniqueMaterials = Array.from(
    new Set(projectBenchmarkRows.map((row) => row.material).filter(Boolean))
  ).sort((a, b) => a.localeCompare(b));

  populateSelect("userMaterialType", uniqueMaterials.length ? uniqueMaterials : FALLBACK_MATERIAL_OPTIONS);
  addOptionIfMissing("userMaterialType", "Other", "Other");

  if (currentValue && Array.from(select.options).some((option) => option.value === currentValue)) {
    select.value = currentValue;
  }
}

async function updateRankingTable() {
  const tbody = document.querySelector("#rankingTable tbody");
  if (!tbody) return;
  tbody.replaceChildren();
  for (const data of projectBenchmarkRows) {
    const row = document.createElement("tr");
    row.dataset.sampleId = data.sampleId;
    row.title = `Project sample ${data.sampleNumber}`;
    const values = [
      data.material,
      formatKilotonnes(data.annualResidueTons, 0),
      Number.isFinite(data.bestCo2UptakeWtPct) ? data.bestCo2UptakeWtPct.toFixed(1) : "--",
      formatKilotonnes(data.co2PotentialTpy, 2),
      data.priorityClass ?? "--",
      formatPublicScore(data.overallPriorityScore)
    ];
    for (const value of values) {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.appendChild(cell);
    }
    tbody.appendChild(row);
  }
}

function calculateTheoreticalCO2Value() {
  const cao = getNumberInput("cao");
  const caco3 = getNumberInput("caco3");
  const mgo = getNumberInput("mgo");
  const na2o = getNumberInput("na2o");
  const k2o = getNumberInput("k2o");
  const so3 = getNumberInput("so3");
  const kcl = getNumberInput("kcl");

  let uptake =
    0.785 * (cao - 0.56 * caco3 - 0.7 * so3)
    + 1.09 * mgo
    + 0.71 * na2o
    + 0.47 * (k2o - 0.63 * kcl);

  return Math.max(uptake, 0);
}

function estimatePracticalUptake(theoreticalUptake, materialType) {
  let factor = 0.90;
  const material = String(materialType || "").toLowerCase();
  if (material.includes("bottom") || material.includes("boiler") || material.includes("slag")) factor = 0.85;
  return theoreticalUptake * factor;
}

function calculateEconomicRadius(lcop) {
  if (!Number.isFinite(lcop) || lcop < 0) return NaN;
  const margin = RESIDUE_SELLING_PRICE_USD_PER_TONNE * CEMENT_REPLACEMENT_RATIO - lcop;
  if (margin <= 0) return 0;
  return margin / TRUCKING_COST_USD_PER_TON_MILE;
}

function calculateCarbonRadius(processingGwp) {
  if (!Number.isFinite(processingGwp) || processingGwp < 0) return NaN;
  const margin = CEMENT_GWP_KG_CO2E_PER_TON * CEMENT_REPLACEMENT_RATIO - processingGwp;
  if (margin <= 0) return 0;
  return margin / TRUCKING_GWP_KG_CO2E_PER_TON_MILE;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function getPublicAmountScaleFactor(availableTons) {
  const tons = Math.max(Number(availableTons) || 1, 1);
  const rawFactor = Math.pow(PUBLIC_REFERENCE_TONS_PER_YEAR / tons, 0.08);
  return clamp(rawFactor, PUBLIC_MIN_SCALE_FACTOR, PUBLIC_MAX_SCALE_FACTOR);
}

function averageFinite(values, fallbackValue) {
  const finiteValues = values.filter((value) => Number.isFinite(value) && value > 0);
  if (!finiteValues.length) return fallbackValue;
  return finiteValues.reduce((sum, value) => sum + value, 0) / finiteValues.length;
}

function getRowsForSelectedMaterial(materialType) {
  const selected = normalizeText(materialType);

  if (!selected || selected === "other") {
    // An unknown material has no matching benchmark. Use an explicit override
    // or the same clearly labelled, optional proxy as other missing materials.
    return [];
  }

  let rows = projectBenchmarkRows.filter((row) => {
    const material = normalizeText(row.material);
    const materialClass = normalizeText(row.materialClass);
    return material === selected || materialClass === selected;
  });

  if (rows.length) return rows;

  rows = projectBenchmarkRows.filter((row) => {
    const material = normalizeText(row.material);
    const materialClass = normalizeText(row.materialClass);
    return material.includes(selected) || selected.includes(material) || materialClass.includes(selected) || selected.includes(materialClass);
  });

  return rows;
}

function medianFinitePositive(values) {
  const sorted = values.filter(v => Number.isFinite(v) && v > 0).sort((x,y) => x-y);
  if (!sorted.length) return NaN;
  const i = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[i] : (sorted[i-1] + sorted[i]) / 2;
}

function optionalUserBenchmark(id) {
  const elem = document.getElementById(id);
  const raw = String(elem?.value ?? "").trim();
  if (!raw) return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`Enter a nonnegative number for ${id}.`);
  return value;
}

function getProjectMaterialBenchmark(materialType, availableTons) {
  const selectedRows = getRowsForSelectedMaterial(materialType);
  const lcops = selectedRows.map(row => row.lcop).filter(v => Number.isFinite(v) && v > 0);
  const gwps = selectedRows.map(row => row.processingGwp).filter(v => Number.isFinite(v) && v > 0);
  const useProxy = Boolean(document.getElementById("useProxyForMissing")?.checked);
  const overrideLcop = optionalUserBenchmark("userLcopOverride");
  const overrideGwp = optionalUserBenchmark("userGwpOverride");
  const proxyLcop = medianFinitePositive(projectBenchmarkRows.map(row => row.lcop));
  const proxyGwp = medianFinitePositive(projectBenchmarkRows.map(row => row.processingGwp));
  function choose(override, known, proxy) {
    if (override !== null) return {value:override, source:"User-entered"};
    if (known.length) return {value:averageFinite(known,NaN),source:"Project material benchmark"};
    if (useProxy && Number.isFinite(proxy)) return {value:proxy,source:"Illustrative cross-material median proxy"};
    return {value:NaN,source:"Unavailable: provide measured or estimated input"};
  }
  const cost=choose(overrideLcop,lcops,proxyLcop);
  const emissions=choose(overrideGwp,gwps,proxyGwp);
  const scaleFactor=getPublicAmountScaleFactor(availableTons);
  return {
    baseLcop:cost.value,
    baseProcessingGwp:emissions.value,
    adjustedLcop:Number.isFinite(cost.value)?cost.value*scaleFactor:NaN,
    adjustedProcessingGwp:Number.isFinite(emissions.value)?emissions.value*scaleFactor:NaN,
    scaleFactor,benchmarkCount:selectedRows.length,
    lcopSourceCount:lcops.length,gwpSourceCount:gwps.length,
    costSource:cost.source,gwpSource:emissions.source,
    illustrative:[cost.source,emissions.source].some(v=>v.includes("proxy")),
    proxyLcop,proxyGwp
  };
}

async function geocodeUserLocation(city, state) {
  const singleLine = `${city}, ${state}, USA`;
  const results = await arcgisModules.locator.addressToLocations(WORLD_GEOCODE_URL, {
    address: { SingleLine: singleLine },
    maxLocations: 1,
    outFields: ["*"]
  });
  if (!results.length) throw new Error(`Could not geocode location: ${singleLine}`);
  return results[0].location;
}

function showScenarioView() {
  // Keep the two project regions and the user-specific radii visible together,
  // matching the original interactive map. No mode selector is required.
  if (publicEconomicRegionLayer) publicEconomicRegionLayer.visible = true;
  if (publicCarbonRegionLayer) publicCarbonRegionLayer.visible = true;
  for (const layer of userScenarioLayers()) layer.visible = true;
}

// ArcGIS geodesic buffers are designed for large/global-scale distances.
function buildUserCarbonGeometry(location, miles) {
  const { Point, geodesicBufferOperator } = arcgisModules;
  const center = new Point({longitude:location.longitude,latitude:location.latitude,spatialReference:{wkid:4326}});
  const geometry = geodesicBufferOperator.execute(center, miles, {unit:"miles",maxDeviation:0.5});
  if (!geometry || geometry.type !== "polygon") throw new Error("Could not create the carbon screening area.");
  return geometry;
}

function addUserMaterialToMap(location, values) {
  const { Graphic, Circle } = arcgisModules;
  closeMapPopup();
  for (const layer of userScenarioLayers()) layer.removeAll();
  if (Number.isFinite(values.economicRadius) && values.economicRadius > 0) {
    userEconomicRingLayer.add(new Graphic({
      geometry:new Circle({center:location,geodesic:true,numberOfPoints:180,radius:values.economicRadius,radiusUnit:"miles"}),
      symbol:{type:"simple-fill",color:[0,154,68,0.11],outline:{color:[0,105,40,1],width:3.5}},
      attributes:values,
      popupTemplate:{title:"My material: economic breakeven",content:
        ECONOMIC_RING_EXPLANATION_HTML +
        "<p><strong>Calculated economic radius:</strong> {economicRadiusText}</p>"+
        "<p>Adjusted processing cost (LCOP): ${adjustedLcop}/tonne. Quantity adjustment factor: {scaleFactor}.</p>"+
        "<p>Benchmark source: {costSource}. Composition changes CO₂ uptake but does not directly recalculate processing cost.</p>"}
    }));
  }
  if (Number.isFinite(values.carbonRadius) && values.carbonRadius > 0) {
    userCarbonRingLayer.add(new Graphic({
      geometry:buildUserCarbonGeometry(location, values.carbonRadius),
      symbol:{type:"simple-fill",color:[35,98,210,0.10],outline:{color:[16,74,190,1],width:3.5,style:"dash"}},
      attributes:values,
      popupTemplate:{title:"My material: carbon breakeven",content:
        CARBON_RING_EXPLANATION_HTML +
        "<p><strong>Calculated carbon radius:</strong> {carbonRadiusText}</p>"+
        "<p>Adjusted processing emissions: {adjustedProcessingGwp} kg CO₂e/tonne. Quantity adjustment factor: {scaleFactor}.</p>"+
        "<p>Benchmark source: {gwpSource}. Composition changes CO₂ uptake, not processing emissions in this model.</p>"}
    }));
  }
  userMaterialLayer.add(new Graphic({
    geometry:location,
    symbol:{type:"simple-marker",style:"diamond",color:[20,20,20,1],size:17,outline:{color:[255,255,255,1],width:2.5}},
    attributes:values,
    popupTemplate:{title:"My material: {materialType}",content:
      "<p>Annual quantity: {availableTons} tonnes/year</p>"+
      "<p>Theoretical CO2 uptake: {theoreticalUptake} wt%</p>"+
      "<p>Practical CO2 uptake: {practicalUptake} wt%</p>"+
      "<p>Annual CO2 uptake: <strong>{annualCO2Potential} tonnes/year</strong></p>"+
      "<p>Economic breakeven radius: {economicRadiusText}</p>"+
      "<p>Carbon breakeven radius: {carbonRadiusText}</p>"+
      "<p>Cost source: {costSource}. GWP source: {gwpSource}.</p>"+
      "<p>Volume affects benchmark scaling; composition affects uptake and annual potential. A calibrated composition-to-cost model is unavailable.</p>"}
  }));
}

function clearScenarioMap(message) {
  closeMapPopup();
  for (const layer of userScenarioLayers()) layer.removeAll();
  const summary = document.getElementById("scenarioSummary");
  if (summary) summary.textContent = message;
}

function clearInvalidScenarioResults(message) {
  for (const id of ["uptakeResult", "practicalUptakeResult", "userCO2PotentialResult", "userEconomicRadiusResult", "userCarbonRadiusResult"]) {
    const field = document.getElementById(id);
    if (field) field.textContent = "--";
  }
  clearScenarioMap("Scenario not displayed: " + message);
  const detail = document.getElementById("benchmarkStatus");
  if (detail) detail.textContent = "Scenario unavailable until valid inputs are supplied.";
}

function validateComposition() {
  const ids = ["cao","caco3","mgo","na2o","k2o","so3","kcl"];
  let sum = 0;
  for (const id of ids) {
    const text = document.getElementById(id)?.value?.trim() ?? "";
    const value = text === "" ? 0 : Number(text);
    if (!Number.isFinite(value) || value < 0 || value > 100) {
      throw new Error(`Invalid ${id.toUpperCase()} composition. Each input must be between 0 and 100 wt%.`);
    }
    sum += value;
  }
  if (sum > 100.000001) throw new Error("Composition values sum to more than 100 wt%.");
}

async function evaluateUserMaterial(autoUpdate = false) {
  const status = document.getElementById("calculatorStatus");
  const requestNumber = ++scenarioRequestNumber;
  let calculationComplete = false;
  try {
    const materialType = document.getElementById("userMaterialType")?.value || "";
    const availableTons = getAvailableTonnes();
    const city = document.getElementById("userCity")?.value?.trim() || "";
    const state = document.getElementById("userState")?.value?.trim() || "";
    if (!materialType || !Number.isFinite(availableTons) || availableTons <= 0) {
      clearInvalidScenarioResults("Select a material and enter a positive annual quantity.");
      if (!autoUpdate) alert("Choose a material and enter a positive quantity with the correct unit.");
      else if (status) status.textContent = "Enter a positive quantity and select a material.";
      return;
    }
    validateComposition();
    const theoreticalUptake = calculateTheoreticalCO2Value();
    const practicalUptake = estimatePracticalUptake(theoreticalUptake, materialType);
    const annualCO2Potential = availableTons * practicalUptake / 100;
    const benchmark = getProjectMaterialBenchmark(materialType, availableTons);
    // If the entered composition cannot capture CO2, do not display a positive
    // transportation allowance as an economically viable mineralization region.
    const economicRadius = annualCO2Potential > 0 ? calculateEconomicRadius(benchmark.adjustedLcop) : 0;
    const carbonRadius = annualCO2Potential > 0 ? calculateCarbonRadius(benchmark.adjustedProcessingGwp) : 0;
    const radiusText = (v) => Number.isFinite(v) ? `${v.toFixed(1)} miles` : "Unavailable (missing material benchmark)";
    document.getElementById("uptakeResult").textContent = `${theoreticalUptake.toFixed(2)} wt%`;
    document.getElementById("practicalUptakeResult").textContent = `${practicalUptake.toFixed(2)} wt%`;
    document.getElementById("userCO2PotentialResult").textContent = `${formatKilotonnes(annualCO2Potential,3)} kt CO2/yr (${formatNumber(annualCO2Potential)} tonnes/yr)`;
    document.getElementById("userEconomicRadiusResult").textContent = radiusText(economicRadius);
    document.getElementById("userCarbonRadiusResult").textContent = radiusText(carbonRadius);
    const benchmarkStatus = document.getElementById("benchmarkStatus");
    if (benchmarkStatus) {
      benchmarkStatus.textContent = `Cost: ${benchmark.costSource} ($${Number.isFinite(benchmark.baseLcop)?benchmark.baseLcop.toFixed(1):"N/A"}/tonne). ` +
        `GWP: ${benchmark.gwpSource} (${Number.isFinite(benchmark.baseProcessingGwp)?benchmark.baseProcessingGwp.toFixed(1):"N/A"} kg CO2e/tonne).`;
      benchmarkStatus.style.color=benchmark.illustrative ? "#8b3e08" : "#333";
    }
    calculationComplete = true;
    if (status) status.textContent = "Composition changes uptake and annual CO2 potential; quantity adjusts cost/GWP through the documented scale factor. Composition cannot change transport radii directly without process cost/emissions data.";
    if (!city || !state) {
      clearScenarioMap("Enter city/state and click Evaluate Material to plot a location.");
      if (status) status.textContent += " Enter city/state and click Evaluate Material to plot a location.";
      return;
    }
    if (!arcgisModules || !view || !userMaterialLayer) return;
    const addressKey = normalizeText(`${city}, ${state}`);
    if (autoUpdate && (!lastScenarioLocation || addressKey !== lastScenarioAddress)) {
      clearScenarioMap("Location changed. Click Evaluate Material to plot the updated location.");
      if (status) status.textContent += " Click Evaluate Material to locate the updated city/state.";
      return;
    }
    if (addressKey !== lastScenarioAddress) clearScenarioMap("Locating the material.");
    const location = addressKey === lastScenarioAddress && lastScenarioLocation
      ? lastScenarioLocation : (await geocodeUserLocation(city,state));
    if (requestNumber !== scenarioRequestNumber) return;
    lastScenarioLocation = location;
    lastScenarioAddress = addressKey;
    hasEvaluatedScenario = true;
    const values = {
      materialType,availableTons:formatNumber(availableTons),
      theoreticalUptake:theoreticalUptake.toFixed(2),
      practicalUptake:practicalUptake.toFixed(2),
      annualCO2Potential:formatNumber(annualCO2Potential),
      benchmarkCount:benchmark.benchmarkCount,
      baseLcop:Number.isFinite(benchmark.baseLcop)?benchmark.baseLcop.toFixed(2):"--",
      baseProcessingGwp:Number.isFinite(benchmark.baseProcessingGwp)?benchmark.baseProcessingGwp.toFixed(2):"--",
      adjustedLcop:Number.isFinite(benchmark.adjustedLcop)?benchmark.adjustedLcop.toFixed(2):"--",
      adjustedProcessingGwp:Number.isFinite(benchmark.adjustedProcessingGwp)?benchmark.adjustedProcessingGwp.toFixed(2):"--",
      scaleFactor:benchmark.scaleFactor.toFixed(3),
      costSource:benchmark.costSource,gwpSource:benchmark.gwpSource,
      illustrative:benchmark.illustrative,
      economicRadius,carbonRadius,
      economicRadiusText:radiusText(economicRadius),carbonRadiusText:radiusText(carbonRadius)
    };
    addUserMaterialToMap(location,values);
    showScenarioView();
    // Preserve the project-wide extent like the original live website, with
    // user circles drawn on top. Only expand if the user location is offscreen.
    if (!autoUpdate && typeof view.toScreen === 'function' &&
        Number.isFinite(view.width) && Number.isFinite(view.height)) {
      try {
        const screen=view.toScreen(location);
        if (!screen || screen.x<12 || screen.y<12 ||
            screen.x>view.width-12 || screen.y>view.height-12) {
          const allGraphics=[...publicEconomicRegionLayer.graphics.toArray(),
            ...userEconomicRingLayer.graphics.toArray(),...userMaterialLayer.graphics.toArray()];
          await view.goTo({target:allGraphics,padding:{top:25,right:25,bottom:25,left:25}});
        }
      } catch(err) { console.warn('Could not include remote material location in map',err); }
    }
  } catch (error) {
    if (requestNumber !== scenarioRequestNumber) return;
    console.error("Material evaluation failed",error);
    if (calculationComplete) {
      clearScenarioMap("Material could not be plotted: " + error.message);
      if (status) status.textContent = `Calculated results are available, but the material could not be plotted: ${error.message}`;
    } else {
      clearInvalidScenarioResults(error.message);
      if (status) status.textContent = `Could not update scenario: ${error.message}`;
    }
  }
}

function attachEvents() {
  const calculate = document.getElementById("calculateBtn");
  if (calculate) {
    calculate.disabled = false;
    calculate.addEventListener("click",()=>evaluateUserMaterial(false));
  }
  // Once a scenario has been plotted, chemistry and quantity edits update
  // its numbers and radii without repeatedly sending geocoding requests.
  const numericIds = ["availableTons","availableUnit","userMaterialType", "cao","caco3","mgo","na2o","k2o","so3","kcl","userLcopOverride","userGwpOverride","useProxyForMissing"];
  for (const id of numericIds) {
    const el = document.getElementById(id);
    if (!el) continue;
    const eventName = ["availableUnit","userMaterialType","useProxyForMissing"].includes(id) ? "change" : "input";
    el.addEventListener(eventName,()=>{
      scenarioRequestNumber += 1;
      closeMapPopup();
      if (!hasEvaluatedScenario) {
        clearScenarioMap("Inputs changed. Click Evaluate Material to calculate and plot these inputs.");
        const status = document.getElementById("calculatorStatus");
        if (status) status.textContent = "Click Evaluate Material to calculate and plot these inputs.";
        return;
      }
      if (scenarioInputTimer) clearTimeout(scenarioInputTimer);
      scenarioInputTimer = setTimeout(()=>{void evaluateUserMaterial(true);},180);
    });
  }
  for (const id of ["userCity","userState"]) {
    const el = document.getElementById(id);
    if (el) el.addEventListener("input",()=>{
      scenarioRequestNumber += 1;
      if (scenarioInputTimer) clearTimeout(scenarioInputTimer);
      lastScenarioLocation = null;
      lastScenarioAddress = "";
      clearScenarioMap("Location changed. Click Evaluate Material to plot the updated location.");
      const status = document.getElementById("calculatorStatus");
      if (status && hasEvaluatedScenario) status.textContent="Location changed. Click Evaluate Material to geocode the new location.";
    });
  }

}

async function loadArcGISModules() {
  if (!window.$arcgis) {
    throw new Error("ArcGIS Maps SDK did not load. Check the script tag in index.html and internet connection.");
  }

  const [Map, MapView, GraphicsLayer, Graphic, Circle, Point, locator, Legend, Expand, LayerList, geodesicBufferOperator] = await window.$arcgis.import([
    "@arcgis/core/Map.js",
    "@arcgis/core/views/MapView.js",
    "@arcgis/core/layers/GraphicsLayer.js",
    "@arcgis/core/Graphic.js",
    "@arcgis/core/geometry/Circle.js",
    "@arcgis/core/geometry/Point.js",
    "@arcgis/core/rest/locator.js",
    "@arcgis/core/widgets/Legend.js",
    "@arcgis/core/widgets/Expand.js",
    "@arcgis/core/widgets/LayerList.js",
    "@arcgis/core/geometry/operators/geodesicBufferOperator.js"
  ]);
  if (!geodesicBufferOperator.isLoaded()) await geodesicBufferOperator.load();

  return { Map, MapView, GraphicsLayer, Graphic, Circle, Point, locator, Legend, Expand, LayerList, geodesicBufferOperator };
}

async function main() {
  // Table and calculator must initialize before a network-dependent map.
  try {
    await loadResidueUpdates();
    await loadSummaryCards();
    await loadProjectBenchmarkRows();
    await updateRankingTable();
  } catch (error) {
    console.error("Local project data failed to initialize",error);
    const el = document.getElementById("tableStatus");
    if (el) el.textContent = `Material data could not load: ${error.message}`;
    return;
  }
  try {
    arcgisModules = await loadArcGISModules();
    await createMap(arcgisModules);
  } catch (error) {
    showMapError("Map could not initialize. Material table and calculator are still available.",error);
  }
  attachEvents();
}

main().catch((error) => {
  showMapError("Application failed to initialize.", error);
});
