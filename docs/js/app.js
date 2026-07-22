const config = window.CO2M_CONFIG;

let residueLayer;
let publicProjectRegionLayer;
let userMaterialLayer;
let view;
let arcgisModules = null;
let projectBenchmarkRows = [];

const CEMENT_PRICE_USD_PER_TON = 80.0;
const CEMENT_GWP_KG_CO2E_PER_TON = 850.0;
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

async function loadSummaryCards() {
  try {
    const response = await fetch("data/summary.json");
    if (!response.ok) throw new Error(`Could not load summary.json. HTTP status: ${response.status}`);
    const summary = await response.json();

    const sampleCount = document.getElementById("sampleCount");
    const mappableResidues = document.getElementById("mappableResidues");
    const totalResidue = document.getElementById("totalResidue");
    const totalCO2Potential = document.getElementById("totalCO2Potential");

    if (sampleCount) sampleCount.textContent = summary.residue_sample_count ?? "--";
    if (mappableResidues) mappableResidues.textContent = summary.residue_mappable_count ?? "--";
    if (totalResidue) totalResidue.textContent = formatMillionTons(summary.total_annual_residue_tons);
    if (totalCO2Potential) totalCO2Potential.textContent = formatMillionTons(summary.total_co2_potential_tpy);

    // Temporary fallback; after ArcGIS loads, material options are rebuilt from the project layer.
    populateSelect("userMaterialType", summary.material_classes || []);
    addOptionIfMissing("userMaterialType", "Other", "Other");
  } catch (error) {
    console.warn("Summary cards failed to load. Continuing with map/table.", error);
    populateSelect("userMaterialType", FALLBACK_MATERIAL_OPTIONS);
    addOptionIfMissing("userMaterialType", "Other", "Other");
  }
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

function createLayers(FeatureLayer, GraphicsLayer) {
  publicProjectRegionLayer = new GraphicsLayer({
    title: "Project Screening Region",
    visible: true
  });

  userMaterialLayer = new GraphicsLayer({
    title: "User Material Screening",
    visible: true
  });

  residueLayer = new FeatureLayer({
    url: config.residueLayerUrl,
    title: "Residue Data Source",
    outFields: ["*"],
    visible: false,
    listMode: "hide"
  });
}

function buildPublicProjectRegionLayer(Graphic) {
  publicProjectRegionLayer.removeAll();

  const carbonRegion = {
    type: "polygon",
    rings: [[
      [-108.0, 38.5], [-101.0, 36.0], [-92.0, 36.0], [-82.0, 39.5],
      [-78.5, 45.5], [-83.5, 51.3], [-94.0, 53.2], [-104.5, 51.0],
      [-111.0, 45.0], [-108.0, 38.5]
    ]],
    spatialReference: { wkid: 4326 }
  };

  const economicRegion = {
    type: "polygon",
    rings: [[
      [-106.0, 41.5], [-99.0, 39.0], [-90.0, 39.6], [-83.0, 43.2],
      [-84.5, 49.3], [-94.0, 51.8], [-103.0, 49.9], [-108.0, 46.0],
      [-106.0, 41.5]
    ]],
    spatialReference: { wkid: 4326 }
  };

  publicProjectRegionLayer.add(
    new Graphic({
      geometry: carbonRegion,
      symbol: {
        type: "simple-fill",
        color: [43, 108, 176, 0.16],
        outline: { color: [43, 108, 176, 0.60], width: 1.5 }
      },
      attributes: { region_name: "Project Carbon Screening Region" },
      popupTemplate: {
        title: "{region_name}",
        content: "This generalized public region represents project-scale carbon breakeven screening potential."
      }
    })
  );

  publicProjectRegionLayer.add(
    new Graphic({
      geometry: economicRegion,
      symbol: {
        type: "simple-fill",
        color: [0, 154, 68, 0.20],
        outline: { color: [0, 120, 50, 0.70], width: 1.5 }
      },
      attributes: { region_name: "Project Economic Screening Region" },
      popupTemplate: {
        title: "{region_name}",
        content: "This generalized public region represents project-scale economic breakeven screening potential."
      }
    })
  );
}

async function createMap(modules) {
  const { Map, MapView, FeatureLayer, GraphicsLayer, Graphic, Legend, Expand, LayerList } = modules;

  createLayers(FeatureLayer, GraphicsLayer);

  const map = new Map({
    basemap: "streets-navigation-vector",
    layers: [publicProjectRegionLayer, userMaterialLayer, residueLayer]
  });

  view = new MapView({
    container: "viewDiv",
    map,
    center: [-96.5, 45.5],
    zoom: 4
  });

  const legendExpand = new Expand({ view, content: new Legend({ view }), expanded: false });
  const layerListExpand = new Expand({ view, content: new LayerList({ view }), expanded: false });

  view.ui.add(layerListExpand, "top-right");
  view.ui.add(legendExpand, "bottom-left");

  await view.when();
  await residueLayer.when();

  buildPublicProjectRegionLayer(Graphic);
  await loadProjectBenchmarkRows();
  try {
  await updateRankingTable();
} catch (error) {
  console.error("Ranking table failed, but map will continue loading:", error);
}

  await view.goTo({ center: [-96.5, 45.5], zoom: 4 });
}

async function loadProjectBenchmarkRows() {
  const query = residueLayer.createQuery();
  query.where = "1=1";
  query.outFields = [
    "material",
    "material_class",
    "annual_residue_tons",
    "best_co2_uptake_wt_pct",
    "co2_potential_tpy",
    "priority_class",
    "overall_priority_score",
    "lcop_usd_per_ton",
    "gwp_processing_kg_co2e_per_ton"
  ];
  query.returnGeometry = false;
  query.orderByFields = ["overall_priority_score DESC"];

  const result = await residueLayer.queryFeatures(query);

  projectBenchmarkRows = result.features.map((feature) => {
    const a = feature.attributes;
    return {
      material: cleanMaterialName(a.material),
      materialRaw: a.material,
      materialClass: cleanMaterialName(a.material_class),
      annualResidueTons: Number(a.annual_residue_tons),
      bestCo2UptakeWtPct: Number(a.best_co2_uptake_wt_pct),
      co2PotentialTpy: Number(a.co2_potential_tpy),
      priorityClass: a.priority_class,
      overallPriorityScore: Number(a.overall_priority_score),
      lcop: Number(a.lcop_usd_per_ton),
      processingGwp: Number(a.gwp_processing_kg_co2e_per_ton)
    };
  });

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
  try {
    const formatCompact = (value) => {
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
    };

    const formatUptake = (value) => {
      if (value === null || value === undefined || value === "") return "--";

      const num = Number(value);

      if (Number.isNaN(num)) return "--";

      return num.toFixed(1).replace(".0", "");
    };

    const formatScore = (value) => {
      if (value === null || value === undefined || value === "") return "--";

      const num = Number(value);

      if (Number.isNaN(num)) return "--";

      return Math.round(num);
    };

    const cleanMaterial = (value) => {
      if (!value) return "--";

      return String(value)
        .replace(/\s*\(C-fines\)\s*/gi, "")
        .trim();
    };

    const query = residueLayer.createQuery();

    query.where = "1=1";
    query.outFields = [
      "material",
      "annual_residue_tons",
      "best_co2_uptake_wt_pct",
      "co2_potential_tpy",
      "priority_class",
      "overall_priority_score"
    ];
    query.returnGeometry = false;
    query.orderByFields = ["overall_priority_score DESC"];

    const result = await residueLayer.queryFeatures(query);

    const tbody = document.querySelector("#rankingTable tbody");

    if (!tbody) return;

    tbody.innerHTML = "";

    result.features.forEach((feature) => {
      const a = feature.attributes;

      const row = document.createElement("tr");

      row.innerHTML = `
        <td>${cleanMaterial(a.material)}</td>
        <td>${formatCompact(a.annual_residue_tons)}</td>
        <td>${formatUptake(a.best_co2_uptake_wt_pct)}</td>
        <td>${formatCompact(a.co2_potential_tpy)}</td>
        <td>${a.priority_class ?? "--"}</td>
        <td>${formatScore(a.overall_priority_score)}</td>
      `;

      tbody.appendChild(row);
    });
  } catch (error) {
    console.error("Public table failed to load:", error);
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
  const margin = CEMENT_PRICE_USD_PER_TON * CEMENT_REPLACEMENT_RATIO - lcop;
  if (margin <= 0) return 0;
  return margin / TRUCKING_COST_USD_PER_TON_MILE;
}

function calculateCarbonRadius(processingGwp) {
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
    return projectBenchmarkRows;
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

  return rows.length ? rows : projectBenchmarkRows;
}

function getProjectMaterialBenchmark(materialType, availableTons) {
  const selectedRows = getRowsForSelectedMaterial(materialType);
  const allRows = projectBenchmarkRows.length ? projectBenchmarkRows : [];

  const fallbackLcop = averageFinite(allRows.map((row) => row.lcop), 60);
  const fallbackGwp = averageFinite(allRows.map((row) => row.processingGwp), 100);

  const baseLcop = averageFinite(selectedRows.map((row) => row.lcop), fallbackLcop);
  const baseProcessingGwp = averageFinite(selectedRows.map((row) => row.processingGwp), fallbackGwp);
  const scaleFactor = getPublicAmountScaleFactor(availableTons);

  return {
    baseLcop,
    baseProcessingGwp,
    adjustedLcop: baseLcop * scaleFactor,
    adjustedProcessingGwp: baseProcessingGwp * scaleFactor,
    scaleFactor,
    benchmarkCount: selectedRows.length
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

function addUserMaterialToMap(location, values) {
  const { Graphic, Circle } = arcgisModules;
  userMaterialLayer.removeAll();

  if (values.economicRadius > 0) {
    userMaterialLayer.add(new Graphic({
      geometry: new Circle({ center: location, geodesic: true, numberOfPoints: 180, radius: values.economicRadius, radiusUnit: "miles" }),
      symbol: { type: "simple-fill", color: [0, 154, 68, 0.18], outline: { color: [0, 120, 50, 1], width: 3 } },
      attributes: values,
      popupTemplate: {
        title: "User Material Economic Breakeven Radius",
        content: `
          <p><strong>Radius:</strong> {economicRadius} miles</p>
          <p><strong>Material benchmark count:</strong> {benchmarkCount}</p>
          <p><strong>Base LCOP:</strong> {baseLcop} $/ton</p>
          <p><strong>Adjusted LCOP:</strong> {adjustedLcop} $/ton</p>
          <p><strong>Amount scale factor:</strong> {scaleFactor}</p>
        `
      }
    }));
  }

  if (values.carbonRadius > 0) {
    userMaterialLayer.add(new Graphic({
      geometry: new Circle({ center: location, geodesic: true, numberOfPoints: 180, radius: values.carbonRadius, radiusUnit: "miles" }),
      symbol: { type: "simple-fill", color: [43, 108, 176, 0.14], outline: { color: [20, 80, 170, 1], width: 3, style: "dash" } },
      attributes: values,
      popupTemplate: {
        title: "User Material Carbon Breakeven Radius",
        content: `
          <p><strong>Radius:</strong> {carbonRadius} miles</p>
          <p><strong>Material benchmark count:</strong> {benchmarkCount}</p>
          <p><strong>Base processing GWP:</strong> {baseProcessingGwp} kg CO₂e/ton</p>
          <p><strong>Adjusted processing GWP:</strong> {adjustedProcessingGwp} kg CO₂e/ton</p>
          <p><strong>Amount scale factor:</strong> {scaleFactor}</p>
        `
      }
    }));
  }

  userMaterialLayer.add(new Graphic({
    geometry: location,
    symbol: { type: "simple-marker", style: "diamond", color: [0, 0, 0, 1], size: 16, outline: { color: [255, 255, 255, 1], width: 2 } },
    attributes: values,
    popupTemplate: {
      title: "User Material Screening Location",
      content: `
        <p><strong>Material type:</strong> {materialType}</p>
        <p><strong>Amount available:</strong> {availableTons} t/yr</p>
        <p><strong>Theoretical CO₂ uptake:</strong> {theoreticalUptake} wt%</p>
        <p><strong>Estimated practical CO₂ uptake:</strong> {practicalUptake} wt%</p>
        <p><strong>Estimated annual CO₂ uptake:</strong> {annualCO2Potential} t/yr</p>
        <p><strong>Material benchmark count:</strong> {benchmarkCount}</p>
        <p><strong>Base LCOP:</strong> {baseLcop} $/ton</p>
        <p><strong>Adjusted LCOP:</strong> {adjustedLcop} $/ton</p>
        <p><strong>Base processing GWP:</strong> {baseProcessingGwp} kg CO₂e/ton</p>
        <p><strong>Adjusted processing GWP:</strong> {adjustedProcessingGwp} kg CO₂e/ton</p>
        <p><strong>Amount scale factor:</strong> {scaleFactor}</p>
        <p><strong>Economic breakeven radius:</strong> {economicRadius} miles</p>
        <p><strong>Carbon breakeven radius:</strong> {carbonRadius} miles</p>
      `
    }
  }));
}

async function evaluateUserMaterial() {
  try {
    const materialType = document.getElementById("userMaterialType").value;
    const availableTons = getNumberInput("availableTons");
    const city = document.getElementById("userCity").value.trim();
    const state = document.getElementById("userState").value.trim();

    if (!materialType) {
      alert("Please select a material type.");
      return;
    }
    if (!availableTons || availableTons <= 0) {
      alert("Please enter the amount available in tons/year.");
      return;
    }
    if (!city || !state) {
      alert("Please enter city and state for the material location.");
      return;
    }

    const theoreticalUptake = calculateTheoreticalCO2Value();
    const practicalUptake = estimatePracticalUptake(theoreticalUptake, materialType);
    const annualCO2Potential = availableTons * practicalUptake / 100;
    const adjusted = getProjectMaterialBenchmark(materialType, availableTons);
    const economicRadius = calculateEconomicRadius(adjusted.adjustedLcop);
    const carbonRadius = calculateCarbonRadius(adjusted.adjustedProcessingGwp);

    document.getElementById("uptakeResult").textContent = `${theoreticalUptake.toFixed(2)} wt%`;
    document.getElementById("practicalUptakeResult").textContent = `${practicalUptake.toFixed(2)} wt%`;
    document.getElementById("userCO2PotentialResult").textContent = `${formatNumber(annualCO2Potential)} t CO₂/yr`;
    document.getElementById("userEconomicRadiusResult").textContent = `${economicRadius.toFixed(1)} miles`;
    document.getElementById("userCarbonRadiusResult").textContent = `${carbonRadius.toFixed(1)} miles`;

    const location = await geocodeUserLocation(city, state);
    const values = {
      materialType,
      availableTons: formatNumber(availableTons),
      theoreticalUptake: theoreticalUptake.toFixed(2),
      practicalUptake: practicalUptake.toFixed(2),
      annualCO2Potential: formatNumber(annualCO2Potential),
      benchmarkCount: adjusted.benchmarkCount,
      baseLcop: adjusted.baseLcop.toFixed(1),
      baseProcessingGwp: adjusted.baseProcessingGwp.toFixed(1),
      adjustedLcop: adjusted.adjustedLcop.toFixed(1),
      adjustedProcessingGwp: adjusted.adjustedProcessingGwp.toFixed(1),
      scaleFactor: adjusted.scaleFactor.toFixed(2),
      economicRadius: Number(economicRadius.toFixed(1)),
      carbonRadius: Number(carbonRadius.toFixed(1))
    };

    addUserMaterialToMap(location, values);
    await view.goTo({ target: userMaterialLayer.graphics.toArray(), zoom: 7 });
  } catch (error) {
    console.error("User material evaluation failed:", error);
    alert(`Material evaluation failed: ${error.message}`);
  }
}

function attachEvents() {
  const calculateButton = document.getElementById("calculateBtn");
  if (calculateButton) calculateButton.addEventListener("click", evaluateUserMaterial);
}

async function loadArcGISModules() {
  if (!window.$arcgis) {
    throw new Error("ArcGIS Maps SDK did not load. Check the script tag in index.html and internet connection.");
  }

  const [Map, MapView, FeatureLayer, GraphicsLayer, Graphic, Circle, locator, Legend, Expand, LayerList] = await window.$arcgis.import([
    "@arcgis/core/Map.js",
    "@arcgis/core/views/MapView.js",
    "@arcgis/core/layers/FeatureLayer.js",
    "@arcgis/core/layers/GraphicsLayer.js",
    "@arcgis/core/Graphic.js",
    "@arcgis/core/geometry/Circle.js",
    "@arcgis/core/rest/locator.js",
    "@arcgis/core/widgets/Legend.js",
    "@arcgis/core/widgets/Expand.js",
    "@arcgis/core/widgets/LayerList.js"
  ]);

  return { Map, MapView, FeatureLayer, GraphicsLayer, Graphic, Circle, locator, Legend, Expand, LayerList };
}

async function main() {
  if (!config) throw new Error("CO2M_CONFIG is missing. Check js/config.js.");
  if (!config.residueLayerUrl || config.residueLayerUrl.includes("PASTE_")) {
    throw new Error("ArcGIS residue FeatureLayer URL is missing or still contains a placeholder in config.js.");
  }

  await loadSummaryCards();
  arcgisModules = await loadArcGISModules();
  await createMap(arcgisModules);
  attachEvents();
}

main().catch((error) => {
  showMapError("Application failed to initialize.", error);
});
