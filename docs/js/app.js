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
const RESOURCE_DATA_VERSION = "appendix-j-20261117";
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
const CEMENT_GWP_KG_CO2E_PER_TON = 896.0;
const TRUCKING_COST_USD_PER_TON_MILE = 0.20;
const TRUCKING_GWP_KG_CO2E_PER_TON_MILE = 3.69;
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
    throw new Error("Summary and application versions do not match. Deploy all four update files together.");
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
  residueCard.title = `Sum of workbook sample rows: ${formatNumber(totalResidue)} tonnes/year (2.73 Mt/yr). Headline follows workbook rounding.`;
  co2Card.title = `Sum of workbook sample rows: ${formatNumber(totalCO2)} tonnes CO2/year (0.1927 Mt/yr). Headline follows workbook rounding.`;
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
// These polygons are enclosing envelopes of geodesic radius circles. Interior
// gaps are included by generalization; do not interpret every point as feasible.
const PROJECT_REGION_ASSUMPTIONS = Object.freeze({
  datasetVersion: "appendix-j-20261117",
  eligibleSamples: 13,
  residueSellingPrice: 80,
  cementGwp: 896,
  method: "Conservative 14-sided enclosing envelope of 13 site breakeven circles, quantity-adjusted and derived in a projected CRS. Straight-line screening, not road routing."
});

// Model explanations are shared by project overview polygons and user-specific rings.
// The $80 benchmark is a selling-price assumption, while ~$160 is a market comparison only.
const ECONOMIC_RING_EXPLANATION_HTML =
  `<p>Ring shows how far each processed residue can be trucked before it loses its cost advantage over cement.</p>
   <p><strong>Economic radius</strong> = ($80/tonne residue selling price − processing cost) ÷ $0.20 per tonne-mile.</p>
   <p>The $80/tonne value is an assumed price: about half the 2024-2026 cement price of ~$160/tonne, so the substitute stays competitive, and slightly above the levelized cost of production (LCOP). The margin is realistic rather than optimistic.</p>`;
const CARBON_RING_EXPLANATION_HTML =
  `<p>Ring shows how far each processed residue can be trucked before it loses its carbon advantage over cement.</p>
   <p><strong>Carbon radius</strong> = (896 kg CO2e/tonne cement reference − processing emissions for residue) ÷ 3.69 kg CO2e per tonne-mile.</p>`;

function buildPublicProjectRegions(Graphic) {
  if (PROJECT_REGION_ASSUMPTIONS.datasetVersion !== RESOURCE_DATA_VERSION ||
      PROJECT_REGION_ASSUMPTIONS.residueSellingPrice !== RESIDUE_SELLING_PRICE_USD_PER_TONNE ||
      PROJECT_REGION_ASSUMPTIONS.cementGwp !== CEMENT_GWP_KG_CO2E_PER_TON) {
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
  const carbonRegion = {
    type: "polygon", rings: [
    [
      [-82.76268, 42.93042], [-88.94639, 49.70956], [-93.03585, 51.19806], [-103.57729, 51.02922], [-105.83661, 50.13062],
      [-107.16849, 48.71284], [-107.43814, 46.97119], [-102.99205, 37.13811], [-98.63304, 33.15520], [-96.81204, 32.45706],
      [-94.82644, 32.45389], [-90.05415, 34.17891], [-83.37801, 39.59874], [-82.56567, 41.21260], [-82.76268, 42.93042]
    ]
    ], spatialReference: {wkid:4326}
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
      content:CARBON_RING_EXPLANATION_HTML}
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
    const graphics = [publicEconomicRegionLayer,publicCarbonRegionLayer]
      .filter(Boolean).flatMap(layer => layer.graphics.toArray());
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
    + 1.01 * mgo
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
      geometry:new Circle({center:location,geodesic:true,numberOfPoints:180,radius:values.carbonRadius,radiusUnit:"miles"}),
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
            ...publicCarbonRegionLayer.graphics.toArray(),...scenarioGraphics()];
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

  const [Map, MapView, GraphicsLayer, Graphic, Circle, Point, locator, Legend, Expand, LayerList] = await window.$arcgis.import([
    "@arcgis/core/Map.js",
    "@arcgis/core/views/MapView.js",
    "@arcgis/core/layers/GraphicsLayer.js",
    "@arcgis/core/Graphic.js",
    "@arcgis/core/geometry/Circle.js",
    "@arcgis/core/geometry/Point.js",
    "@arcgis/core/rest/locator.js",
    "@arcgis/core/widgets/Legend.js",
    "@arcgis/core/widgets/Expand.js",
    "@arcgis/core/widgets/LayerList.js"
  ]);

  return { Map, MapView, GraphicsLayer, Graphic, Circle, Point, locator, Legend, Expand, LayerList };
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
