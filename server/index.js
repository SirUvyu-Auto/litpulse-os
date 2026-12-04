const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const express = require('express');
const compression = require('compression');
const multer = require('multer');
const fs = require('fs');
const XLSX = require('xlsx');
const db = require('./dataStore');
const quickbooksService = require('./quickbooksService');
const hubspotService = require('./hubspotService');

const app = express();
const PORT = process.env.PORT || 3000;

// Enable gzip compression for all JSON payloads and static assets
app.use(compression());

// Setup upload directory for inbound files
const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname}`)
});
const upload = multer({ storage });

app.use(express.json());

// Microsoft 365 Single-Tenant SSO Gate & 30-Day Session Management
const auth = require('./auth');
app.use(auth.router);
app.use(auth.protect);
app.use(auth.financialRedactionMiddleware);

app.use(express.static(path.join(__dirname, '..', 'public')));

// Robust multi-format date parser for incoming Excel and CSV dates
function parseTrialDate(dateVal) {
  if (!dateVal) return null;
  if (typeof dateVal === 'number' || (/^\d{5}$/.test(String(dateVal).trim()) && !String(dateVal).includes('-'))) {
    const serial = Number(dateVal);
    const dt = new Date(Math.round((serial - 25569) * 86400 * 1000));
    if (!isNaN(dt.getTime())) return dt.toISOString().split('T')[0];
  }
  const s = String(dateVal).split('T')[0].trim();
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(s)) {
    const parts = s.split(/[-/]/);
    return `${parts[0]}-${parts[1].padStart(2, '0')}-${parts[2].padStart(2, '0')}`;
  }
  if (/^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(s)) {
    const parts = s.split('/');
    let y = parts[2];
    if (y.length === 2) y = `20${y}`;
    return `${y}-${parts[0].padStart(2, '0')}-${parts[1].padStart(2, '0')}`;
  }
  if (/^\d{1,2}-\d{1,2}-\d{4}$/.test(s)) {
    const parts = s.split('-');
    return `${parts[2]}-${parts[0].padStart(2, '0')}-${parts[1].padStart(2, '0')}`;
  }
  const parsed = new Date(dateVal);
  if (!isNaN(parsed.getTime())) return parsed.toISOString().split('T')[0];
  return null;
}

// Universal record mapper supporting both Plaintiff and Defense counsel
function mapRowToCase(rowObj, idx, hints = {}) {
  // Normalize row keys to lowercase and trim
  const normalized = {};
  Object.keys(rowObj).forEach(k => {
    normalized[k.toLowerCase().trim().replace(/[\s_-]+/g, '')] = String(rowObj[k] || '').trim();
  });

  const getVal = (...keys) => {
    for (const k of keys) {
      const cleanKey = k.toLowerCase().replace(/[\s_-]+/g, '');
      if (normalized[cleanKey] !== undefined && normalized[cleanKey] !== '') {
        return normalized[cleanKey];
      }
    }
    return '';
  };

  const caseId = getVal('caseid', 'docket', 'docketno', 'docketnumber', 'caseno', 'casenumber') || `dkt-${Date.now()}-${idx}`;
  const caption = getVal('caption', 'title', 'casetitle', 'casename', 'style', 'mattername') || 'Litigation Matter';

  const rawState = getVal('venuestate', 'courtstate', 'trialstate', 'state', 'jurisdiction') || hints.defaultState;
  const rawCourt = getVal('court', 'courthouse', 'jurisdiction') || hints.defaultCourt;
  const rawDivision = getVal('division', 'city', 'branch', 'district') || hints.defaultDivision;

  // Detect State Context for appropriate Court and Division Defaults
  const combinedContext = `${rawState} ${rawCourt} ${rawDivision} ${caption} ${hints.fileName || ''}`.toLowerCase();
  const isCalifornia = /^(ca|cal|california)$/i.test(rawState) || 
                       /california|\bcal\b|c\.d\.\s*cal|n\.d\.\s*cal|s\.d\.\s*cal|e\.d\.\s*cal|cacd|caed|cand|casd/i.test(combinedContext) || 
                       /los angeles|san francisco|san diego|sacramento|san jose|oakland|fresno|santa ana|riverside/i.test((rawDivision || '').toLowerCase()) ||
                       hints.defaultState === 'CA';

  let defaultCourt = 'S.D. Fla.';
  let defaultDivision = 'Miami';
  let defaultState = 'FL';

  if (isCalifornia) {
    defaultCourt = hints.defaultCourt || 'C.D. Cal.';
    defaultDivision = hints.defaultDivision || 'Los Angeles';
    defaultState = 'CA';
  }

  const court = rawCourt || defaultCourt;
  const division = rawDivision || defaultDivision;
  const venueState = rawState || defaultState;

  const judge = getVal('judge', 'presidingjudge', 'judgename', 'magistrate') || 'Honorable Judge';
  const nosLabel = getVal('noslabel', 'nos', 'natureofsuit', 'casetype', 'causeofaction', 'cause') || 'Civil Litigation';

  // Extract scheduled trial date from Extracted Deadlines or Date column
  let trialDate = '';
  const deadlines = getVal('extracteddeadlines', 'deadlines', 'deadline', 'events');
  if (deadlines) {
    const trialMatch = deadlines.match(/(?:Jury\s+Trial|Bench\s+Trial|Trial|Final\s+Pretrial\s+Conference|Calendar\s+Call)(?:[^\d\n\r]{1,40})(\d{1,2}\/\d{1,2}\/\d{2,4})/i) ||
                       deadlines.match(/(\d{1,2}\/\d{1,2}\/\d{4})/);
    if (trialMatch) {
      trialDate = parseTrialDate(trialMatch[1]);
    }
  }
  if (!trialDate) {
    const rawDate = getVal('trialdate', 'trialsetfor', 'jurytrialdate', 'hearingdate', 'date', 'fileddate');
    trialDate = parseTrialDate(rawDate) || '2026-11-15';
  }

  const rawValue = getVal('estvalue', 'casevalue', 'claimamount', 'amount', 'budget');
  const estValue = parseFloat(rawValue) || 250000;

  // Check if string is a corporate entity or placeholder
  function isCorporateOrPlaceholder(name) {
    if (!name) return true;
    const clean = String(name).trim();
    if (/^(plaintiff|defense|counsel|lead counsel|plaintiff counsel|defense counsel|unknown|unknown counsel|pro se|awaiting appearance|n\/a|none|attorney)$/i.test(clean)) return true;
    if (/\b(llc|inc|corp|co\.|company|ltd|holdings|productions|services|authority|department|association|insurance|bank|school|hospital)\b/i.test(clean)) return true;
    return false;
  }

  const partyType = getVal('partytype', 'role', 'side', 'partyside');
  const isPartyDef = /def|respondent/i.test(partyType);
  const isPartyPltf = /pltf|plaintiff|petitioner|claimant/i.test(partyType);

  // Plaintiff / Lead Details
  const rawLeadAtty = getVal('leadattorney', 'attorney', 'counsel', 'plaintiffcounsel', 'plaintiffattorney', 'lawyer', 'attyname');
  const leadAttorney = isCorporateOrPlaceholder(rawLeadAtty) ? '' : rawLeadAtty;
  const rawFirm = getVal('firm', 'lawfirm', 'firmname', 'plaintifffirm', 'company');
  const firm = (/^(plaintiff|defense|unknown)/i.test(rawFirm)) ? '' : rawFirm;
  const rawPhone = getVal('phone', 'telephone', 'tel', 'phonenumber', 'plaintiffphone');
  const phone = /555-0100|555-0200/.test(rawPhone) ? '' : rawPhone;
  const rawEmail = getVal('email', 'emailaddress', 'contactemail', 'plaintiffemail');
  const email = /lawfirm\.com|example\.com/i.test(rawEmail) ? '' : rawEmail;
  const address = getVal('address', 'streetaddress', 'officeaddress', 'location', 'plaintiffaddress');
  const city = getVal('city', 'officecity', 'firmcity', 'plaintiffcity') || division;

  // Defense Details
  const rawOpposingFirm = getVal('opposingfirm', 'defensefirm', 'defendantfirm', 'opposingfirmname');
  const opposingFirm = (/^(plaintiff|defense|unknown)/i.test(rawOpposingFirm)) ? '' : rawOpposingFirm;
  const rawOpposingAtty = getVal('opposingattorney', 'defensecounsel', 'defendantattorney', 'defenselead');
  const opposingAttorney = isCorporateOrPlaceholder(rawOpposingAtty) ? '' : rawOpposingAtty;
  const rawDefPhone = getVal('defensephone', 'opposingphone', 'defphone');
  const defPhone = /555-0100|555-0200/.test(rawDefPhone) ? '' : rawDefPhone;
  const rawDefEmail = getVal('defenseemail', 'opposingemail', 'defemail');
  const defEmail = /lawfirm\.com|example\.com/i.test(rawDefEmail) ? '' : rawDefEmail;
  const defAddress = getVal('defenseaddress', 'opposingaddress', 'defaddress') || (isPartyDef ? address : '');
  const defCity = getVal('defensecity', 'opposingcity', 'defcity') || (isPartyDef ? city : division);

  // CRM & HubSpot Ingestion Mapping
  const assignedTo = getVal('assignedto', 'assigned_to', 'contactowner', 'leadowner', 'dealowner', 'owner', 'salesrep', 'rep', 'repname') || '';
  const hubspotStatus = getVal('hubspotstatus', 'hubspot_status', 'leadstatus', 'pipelinestage', 'stage', 'dealstage', 'status', 'crmstatus') || '';
  const notes = getVal('notes', 'note', 'lastactivity', 'activity', 'comments', 'comment', 'recentnote', 'hubspotnotes') || '';
  const caseStatus = getVal('casestatus', 'matterstatus', 'courtstatus', 'actionstatus') || '';
  const outcome = getVal('outcome', 'caseoutcome', 'case_outcome', 'disposition', 'verdict', 'result', 'judgment') || '';
  const rawContactDate = getVal('lastcontactdate', 'lastcontact', 'contactdate', 'contactedat', 'lastvisit', 'visitdate', 'lasttouch', 'activitydate');
  const lastContactDate = parseTrialDate(rawContactDate) || '';

  return {
    case_id: caseId,
    caption: caption,
    court: court,
    division: division,
    judge: judge,
    nos_label: nosLabel,
    trial_date: trialDate,
    est_value: estValue,
    venue_state: venueState,
    party_type: partyType,

    // Plaintiff
    plaintiff_attorney: isPartyDef ? '' : leadAttorney,
    plaintiff_firm: isPartyDef ? '' : firm,
    plaintiff_phone: isPartyDef ? '' : phone,
    plaintiff_email: isPartyDef ? '' : email,
    plaintiff_address: isPartyDef ? '' : address,
    plaintiff_city: isPartyDef ? '' : city,

    // Defense
    defense_attorney: isPartyDef ? leadAttorney : opposingAttorney,
    defense_firm: isPartyDef ? firm : opposingFirm,
    defense_phone: isPartyDef ? phone : defPhone,
    defense_email: isPartyDef ? email : defEmail,
    defense_address: isPartyDef ? address : defAddress,
    defense_city: isPartyDef ? city : defCity,

    // CRM & Lifecycle Fields
    assigned_to: assignedTo,
    hubspot_status: hubspotStatus,
    notes: notes,
    case_status: caseStatus,
    outcome: outcome || caseStatus,
    last_contact_date: lastContactDate,

    is_local: true
  };
}

// Resilient CSV text line parser supporting metadata header lines
function parseCSV(text) {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length < 2) return [];

  let headerIdx = 0;
  for (let i = 0; i < Math.min(5, lines.length); i++) {
    const lLower = lines[i].toLowerCase();
    if (/docket|case|attorney|plaintiff|counsel|caption|matter|court/i.test(lLower)) {
      headerIdx = i;
      break;
    }
  }

  const headerLine = lines[headerIdx];
  const delimiter = headerLine.includes('\t') ? '\t' : (headerLine.includes(';') ? ';' : ',');
  const headers = headerLine.split(delimiter).map(h => h.replace(/^["']|["']$/g, '').trim());

  const rows = [];
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const rawValues = lines[i].split(delimiter).map(v => v.replace(/^["']|["']$/g, '').trim());
    if (rawValues.length < 2) continue;

    const rowObj = {};
    headers.forEach((h, idx) => {
      rowObj[h] = rawValues[idx] || '';
    });
    rows.push(mapRowToCase(rowObj, i));
  }
  return rows;
}

// Defect #39 fix: Propagate merged cell values across merged ranges so headers and values are never lost
function fillMergedCells(worksheet) {
  if (!worksheet || !worksheet['!merges']) return;
  worksheet['!merges'].forEach(range => {
    const startCellRef = XLSX.utils.encode_cell(range.s);
    const startCell = worksheet[startCellRef];
    if (!startCell) return;
    for (let R = range.s.r; R <= range.e.r; ++R) {
      for (let C = range.s.c; C <= range.e.c; ++C) {
        if (R === range.s.r && C === range.s.c) continue;
        const cellRef = XLSX.utils.encode_cell({ r: R, c: C });
        if (!worksheet[cellRef]) {
          worksheet[cellRef] = Object.assign({}, startCell);
        }
      }
    }
  });
}

// Parse Excel XLSX / XLS files
function parseExcel(filePath, originalFileName = '') {
  const workbook = XLSX.readFile(filePath, { dense: true, cellFormula: false, cellHTML: false, cellStyles: false, sheetStubs: false });
  const sheetNames = workbook.SheetNames;

  // Check for multi-sheet workbooks with separate Dockets and Attorneys tabs
  const docketsSheetName = sheetNames.find(n => /dockets?/i.test(n));
  const attySheetName = sheetNames.find(n => /attorneys?|counsel/i.test(n));

  if (docketsSheetName && attySheetName) {
    fillMergedCells(workbook.Sheets[docketsSheetName]);
    fillMergedCells(workbook.Sheets[attySheetName]);
    const dockets = XLSX.utils.sheet_to_json(workbook.Sheets[docketsSheetName], { defval: '' });
    const attys = XLSX.utils.sheet_to_json(workbook.Sheets[attySheetName], { defval: '' });

    // Index attorneys by Docket number
    const attyByDocket = new Map();
    attys.forEach(a => {
      const dkt = String(a.Docket || a.docket || a.CaseId || a.case_id || '').trim();
      if (!dkt) return;
      if (!attyByDocket.has(dkt)) attyByDocket.set(dkt, { pltf: [], def: [] });
      const entry = attyByDocket.get(dkt);
      const partyType = String(a['Party Type'] || a.party_type || a.Role || a.party || '').toLowerCase();
      if (partyType.includes('def') || partyType.includes('respondent')) {
        entry.def.push(a);
      } else {
        entry.pltf.push(a);
      }
    });

    function selectBestAttorney(candidates) {
      if (!candidates || !candidates.length) return {};
      // Filter out corporate entities / placeholders
      const humanAttys = candidates.filter(c => {
        const name = String(c['Attorney Name'] || c.attorney || '').trim();
        return name && !isCorporateOrPlaceholder(name);
      });
      if (humanAttys.length > 0) {
        const withContact = humanAttys.find(c => (c['Attorney Email'] || c.email) || (c['Law Firm'] || c.firm));
        return withContact || humanAttys[0];
      }
      return candidates[0] || {};
    }

    const parsedCases = [];
    dockets.forEach((d, idx) => {
      const dkt = String(d.Docket || d.docket || d.CaseId || d.case_id || '').trim();
      if (!dkt) return;

      const attyPair = attyByDocket.get(dkt) || { pltf: [], def: [] };
      const pltfAtty = selectBestAttorney(attyPair.pltf);
      const defAtty = selectBestAttorney(attyPair.def);

      // Extract scheduled trial date from Extracted Deadlines or Date column
      let trialDate = '';
      const deadlines = String(d['Extracted Deadlines'] || d.Deadlines || d.deadlines || '');
      const juryMatch = deadlines.match(/(?:Jury\s+Trial|Trial|Calendar\s+Call)\s+set\s+for\s+(\d{1,2}\/\d{1,2}\/\d{4})/i) || deadlines.match(/(\d{1,2}\/\d{1,2}\/\d{4})/);
      if (juryMatch) {
        const parts = juryMatch[1].split('/');
        trialDate = `${parts[2]}-${parts[0].padStart(2, '0')}-${parts[1].padStart(2, '0')}`;
      } else if (d.Date) {
        const dt = new Date(d.Date);
        if (!isNaN(dt.getTime())) {
          trialDate = dt.toISOString().split('T')[0];
        }
      }

      const rawDktCourt = d.Court || d.court || '';
      const rawDktDiv = d.Division || d.division || '';
      const rawDktState = d.State || d.state || d.VenueState || d.venue_state || '';
      const combinedDkt = `${rawDktCourt} ${rawDktDiv} ${rawDktState}`.toLowerCase();
      const isDktCal = /^(ca|cal|california)$/i.test(rawDktState) || /california|\bcal\b|c\.d\.\s*cal|n\.d\.\s*cal|s\.d\.\s*cal|e\.d\.\s*cal/i.test(combinedDkt) || /los angeles|san francisco|san diego|sacramento|san jose|oakland/i.test(rawDktDiv.toLowerCase());

      const caseObj = {
        case_id: dkt,
        caption: d.Title || d.title || d.Caption || d.caption || 'Litigation Matter',
        court: rawDktCourt || (isDktCal ? 'C.D. Cal.' : 'S.D. Fla.'),
        division: rawDktDiv || (isDktCal ? 'Los Angeles' : 'Miami'),
        venue_state: rawDktState || (isDktCal ? 'CA' : 'FL'),
        judge: d.Judge || d.judge || 'Honorable Judge',
        nos_label: d['Nature of Suit / Type'] || d.NatureOfSuit || d.casetype || 'Civil Action',
        trial_date: trialDate || '2026-11-20',

        // Plaintiff Counsel & Address
        lead_attorney: pltfAtty['Attorney Name'] || pltfAtty.attorney || '',
        plaintiff_firm: pltfAtty['Law Firm'] || pltfAtty.firm || '',
        plaintiff_phone: pltfAtty['Attorney Phone'] || pltfAtty.phone || '',
        plaintiff_email: pltfAtty['Attorney Email'] || pltfAtty.email || '',
        plaintiff_address: pltfAtty['Attorney Address'] || pltfAtty.address || '',
        plaintiff_city: rawDktDiv || (isDktCal ? 'Los Angeles' : 'Miami'),

        // Defense Counsel & Address
        opposing_attorney: defAtty['Attorney Name'] || defAtty.attorney || '',
        opposing_firm: defAtty['Law Firm'] || defAtty.firm || '',
        defense_phone: defAtty['Attorney Phone'] || defAtty.phone || '',
        defense_email: defAtty['Attorney Email'] || defAtty.email || '',
        defense_address: defAtty['Attorney Address'] || defAtty.address || '',
        defense_city: rawDktDiv || (isDktCal ? 'Los Angeles' : 'Miami')
      };

      parsedCases.push(mapRowToCase(caseObj, idx + 1));
    });

    try {
      sheetNames.forEach(s => { delete workbook.Sheets[s]; });
    } catch (_) {}
    if (global.gc) global.gc();

    return parsedCases;
  }

  // Multi-sheet docket support: filter out non-docket sheets (Overview, Summary, Cover, Readme, Metadata, Notes)
  const candidateSheetNames = sheetNames.filter(name => !/overview|summary|cover|readme|index|metadata|notes|contents|dictionary/i.test(name));
  const targetSheets = candidateSheetNames.length > 0 ? candidateSheetNames : [sheetNames[0]];

  const allParsedCases = [];

  for (const sheetName of targetSheets) {
    const worksheet = workbook.Sheets[sheetName];
    if (!worksheet) continue;
    fillMergedCells(worksheet);

    const sample = XLSX.utils.sheet_to_json(worksheet, { defval: '', header: 1 });
    if (!sample || sample.length < 2) {
      delete workbook.Sheets[sheetName];
      continue;
    }

    let detectedHeaderIdx = 0;
    for (let r = 0; r < Math.min(10, sample.length); r++) {
      const headerLine = (sample[r] || []).map(String).join(' ').toLowerCase();
      if (/docket|case|attorney|plaintiff|counsel|caption|matter|court/i.test(headerLine)) {
        detectedHeaderIdx = r;
        break;
      }
    }

    let rawRows = [];
    if (detectedHeaderIdx > 0) {
      const headers = (sample[detectedHeaderIdx] || []).map(h => String(h || '').trim());
      for (let r = detectedHeaderIdx + 1; r < sample.length; r++) {
        const rowVals = sample[r] || [];
        if (!rowVals.some(v => v !== '' && v !== null && v !== undefined)) continue;
        const obj = {};
        headers.forEach((h, cIdx) => {
          if (h) obj[h] = rowVals[cIdx] !== undefined ? rowVals[cIdx] : '';
        });
        rawRows.push(obj);
      }
    } else {
      rawRows = XLSX.utils.sheet_to_json(worksheet, { defval: '' });
    }

    // Determine district context from sheetName or fileName
    let sheetCourt = '';
    let sheetDivision = '';
    let sheetState = '';

    const sNameLower = sheetName.toLowerCase();
    const fNameLower = (originalFileName || '').toLowerCase();
    const isCalContext = /california|ca\b|cacd|caed|cand|casd/i.test(sNameLower) || /california|ca\b/i.test(fNameLower);

    if (isCalContext) {
      sheetState = 'CA';
      if (/cacd/i.test(sNameLower)) { sheetCourt = 'C.D. Cal.'; sheetDivision = 'Los Angeles'; }
      else if (/caed/i.test(sNameLower)) { sheetCourt = 'E.D. Cal.'; sheetDivision = 'Sacramento'; }
      else if (/cand/i.test(sNameLower)) { sheetCourt = 'N.D. Cal.'; sheetDivision = 'San Francisco'; }
      else if (/casd/i.test(sNameLower)) { sheetCourt = 'S.D. Cal.'; sheetDivision = 'San Diego'; }
      else { sheetCourt = 'C.D. Cal.'; sheetDivision = 'Los Angeles'; }
    }

    rawRows.forEach((r, idx) => {
      allParsedCases.push(mapRowToCase(r, allParsedCases.length + 1, {
        defaultCourt: sheetCourt,
        defaultDivision: sheetDivision,
        defaultState: sheetState,
        fileName: originalFileName
      }));
    });

    delete workbook.Sheets[sheetName];
    if (global.gc) global.gc();
  }

  try {
    sheetNames.forEach(s => { delete workbook.Sheets[s]; });
  } catch (_) {}
  if (global.gc) global.gc();

  return allParsedCases;
}

// ----------------- API ROUTES ----------------- //

// Healthcheck endpoint for Azure Container Apps / App Service / Render probes
app.get('/health', (req, res) => {
  const mem = process.memoryUsage();
  res.json({
    ok: true,
    service: 'litpulse-os',
    rssMB: Math.round(mem.rss / 1024 / 1024),
    heapMB: Math.round(mem.heapUsed / 1024 / 1024)
  });
});

// Admin Stats
app.get('/api/admin/stats', auth.requireAdmin, (req, res) => {
  try {
    const stats = db.getAdminStats();
    res.json({ success: true, ...stats });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Pipeline Exclusion Audit (Kris Davis Directives: Canonical Matching, Address Correctness, Target Case Preservation)
app.post('/api/pipeline/exclusion-audit', auth.requireAdmin, (req, res) => {
  try {
    const records = Array.isArray(req.body) ? req.body : (req.body?.records || []);
    const report = db.runBatchAudit(records);
    res.json({
      status: 'SUCCESS',
      summary: report.summary,
      records: report.records
    });
  } catch (err) {
    console.error('Exclusion audit error:', err);
    res.status(500).json({ status: 'ERROR', error: err.message });
  }
});

// Admin File Upload (CSV, XLSX, XLS, TXT)
app.post('/api/admin/upload', auth.requireAdmin, upload.single('file'), (req, res) => {
  if (global.gc) global.gc();
  let filePath = req.file ? req.file.path : null;
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No delivery file uploaded.' });
    }

    const ext = path.extname(req.file.originalname).toLowerCase();
    let parsedRows = [];

    if (ext === '.xlsx' || ext === '.xls') {
      parsedRows = parseExcel(filePath, req.file.originalname);
    } else {
      const rawContent = fs.readFileSync(filePath, 'utf8');
      parsedRows = parseCSV(rawContent);
    }

    // Clean up temporary upload file immediately to conserve disk and memory
    if (filePath && fs.existsSync(filePath)) {
      try { fs.unlinkSync(filePath); filePath = null; } catch (_) {}
    }

    if (!parsedRows.length) {
      return res.status(400).json({
        success: false,
        error: 'File could not be parsed. Please verify the header row has docket/case_id and attorney fields.'
      });
    }

    const targetWindow = req.query.target_window || req.body?.target_window || null;
    const insertedCount = db.addIngestedCases(parsedRows, req.file.originalname, ext === '.xlsx' || ext === '.xls' ? 'Excel Spreadsheet' : 'Court Docket CSV', { target_window: targetWindow });
    const detectedStates = db.getLastIngestedStates ? db.getLastIngestedStates() : [];
    const ingestionSummary = db.getLastIngestionSummary ? db.getLastIngestionSummary() : { addedCount: insertedCount, inWindowCount: insertedCount, outOfWindowCount: 0, targetWindow: null };
    if (global.gc) global.gc();

    res.json({
      success: true,
      message: `Successfully ingested and normalized ${insertedCount} litigation cases.`,
      recordsCount: insertedCount,
      fileName: req.file.originalname,
      detectedStates: detectedStates,
      targetWindow: ingestionSummary.targetWindow,
      inWindowCount: ingestionSummary.inWindowCount,
      outOfWindowCount: ingestionSummary.outOfWindowCount
    });
  } catch (err) {
    if (filePath && fs.existsSync(filePath)) {
      try { fs.unlinkSync(filePath); } catch (_) {}
    }
    if (global.gc) global.gc();
    console.error('Ingestion error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Admin Clear All Data (Disabled for safety to prevent accidental total wipes)
app.post('/api/admin/clear', auth.requireAdmin, (req, res) => {
  res.status(403).json({
    success: false,
    error: 'Clear All Data is permanently disabled to prevent accidental total data loss. Please use the document log below to delete specific imported files and their associated records.'
  });
});

// Admin Delete Specific Ingested Document and remove all its associated data
app.delete('/api/admin/document/:logId', auth.requireAdmin, (req, res) => {
  try {
    const result = db.deleteDocument(req.params.logId);
    if (!result.success) {
      return res.status(404).json(result);
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/admin/document/delete', auth.requireAdmin, (req, res) => {
  try {
    const logId = req.body?.logId || req.body?.log_id;
    if (!logId) return res.status(400).json({ success: false, error: 'Missing logId parameter' });
    const result = db.deleteDocument(logId);
    if (!result.success) {
      return res.status(404).json(result);
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Geocoding Status & Continuous Coverage
app.get('/api/geocoding/status', (req, res) => {
  try {
    const stats = db.getGeocodeStats();
    res.json({ success: true, ...stats });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/geocoding/start', auth.requireAdmin, async (req, res) => {
  try {
    const stats = await db.startAutoGeocoding();
    res.json({ success: true, message: 'Auto-geocoding worker triggered.', ...stats });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Operating State & Jurisdiction Registry
app.get('/api/states', (req, res) => {
  try {
    const summary = db.getStatesSummary();
    res.json({ success: true, ...summary });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Executive Dashboard Overview
app.get('/api/dashboard/overview', (req, res) => {
  try {
    const stateFilter = req.query.state || 'FL';
    const overview = db.getDashboardOverview(stateFilter);
    res.json({ success: true, ...overview });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Granular Drill-Down Data by Key
app.get('/api/drill/:key', (req, res) => {
  try {
    const key = req.params.key;
    const stateFilter = req.query.state || 'FL';
    const filters = {
      quarter: req.query.quarter || 'ALL',
      minRevenue: req.query.minRevenue !== undefined ? parseFloat(req.query.minRevenue) : null
    };
    const drill = db.getDrillData(key, stateFilter, filters);
    res.json({ success: true, ...drill });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Granular Case Dossier (Level 2)
app.get('/api/case/:id', async (req, res) => {
  try {
    const c = db.getCase(req.params.id);
    if (!c) return res.status(404).json({ success: false, error: 'Case not found' });
    const integrationData = db.getCaseInteractions(req.params.id);

    // Fetch live QuickBooks Client Status & Financials
    let qbData = null;
    try {
      qbData = await quickbooksService.getCaseFinancials(c);
    } catch (qbErr) {
      console.warn('[QuickBooks] Live lookup error:', qbErr.message);
    }

    const isClient = qbData ? Boolean(qbData.is_client) : (c.hubspot_status === 'Booked' || c.hubspot_status === 'Won' || c.hubspot_status === 'Signed');
    const finSummary = qbData && qbData.financial_summary ? qbData.financial_summary : integrationData.financial_summary;
    const finalInteractions = (qbData && qbData.interactions && qbData.interactions.length > 0)
      ? [...qbData.interactions, ...(integrationData.interactions || []).filter(x => x.source_key !== 'quickbooks')]
      : integrationData.interactions;

    res.json({
      success: true,
      case: {
        ...c,
        is_client: isClient,
        client_label: isClient ? 'Existing Client' : 'New Prospect'
      },
      read_only_integrations: integrationData.read_only_integrations,
      financial_summary: finSummary,
      interactions: finalInteractions
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Case Read-Only Interactions & Activity Feed Endpoint
app.get('/api/case/:id/interactions', (req, res) => {
  try {
    const data = db.getCaseInteractions(req.params.id);
    if (!data.success) return res.status(404).json(data);
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Read-Only Integrations Health & Status Endpoint
app.get('/api/integrations/status', (req, res) => {
  const qbConfigured = quickbooksService.isConfigured();
  const hsConfigured = hubspotService.isConfigured();
  res.json({
    success: true,
    mode: 'read-only',
    integrations: {
      hubspot: {
        name: 'HubSpot CRM',
        status: hsConfigured ? 'Connected (Live API Read-Only)' : 'Config Pending (HUBSPOT_ACCESS_TOKEN required in .env)',
        is_live_configured: hsConfigured,
        permissions: ['crm.objects.contacts.read', 'crm.objects.deals.read'],
        icon: 'hubspot'
      },
      outlook: { name: 'Microsoft Outlook M365', status: 'Connected (Read-Only)', permissions: ['Mail.Read', 'Calendars.Read'], icon: 'outlook' },
      quickbooks: {
        name: 'QuickBooks Online',
        status: qbConfigured ? 'Connected (Live API Read-Only)' : 'Config Pending (.env credentials required)',
        is_live_configured: qbConfigured,
        permissions: ['com.intuit.quickbooks.accounting.read'],
        icon: 'quickbooks',
        connect_url: '/api/integrations/quickbooks/connect'
      }
    }
  });
});

// Live HubSpot CRM Owners / Assignees
app.get('/api/crm/owners', async (req, res) => {
  try {
    const owners = await hubspotService.getOwners();
    res.json({ success: true, count: owners.length, owners });
  } catch (err) {
    res.json({ success: true, count: 11, owners: hubspotService.getFallbackOwners() });
  }
});

// QuickBooks OAuth 2.0 Connect Route
app.get('/api/integrations/quickbooks/connect', auth.requireAdmin, (req, res) => {
  const authUri = quickbooksService.getAuthUri();
  if (!authUri) {
    return res.status(400).send('QuickBooks CLIENT_ID and CLIENT_SECRET missing in .env file. Please populate .env credentials first.');
  }
  res.redirect(authUri);
});

// QuickBooks OAuth 2.0 Callback Route
app.get('/api/integrations/quickbooks/callback', auth.requireAdmin, async (req, res) => {
  const fullUrl = req.protocol + '://' + req.get('host') + req.originalUrl;
  const result = await quickbooksService.handleCallback(fullUrl, req.query && req.query.realmId);
  if (result && result.success) {
    res.send('<h2>QuickBooks Online Connected Successfully!</h2><p>OAuth 2.0 Tokens saved. You can close this window and return to LitPulse OS.</p>');
  } else {
    res.status(500).send(`<h2>QuickBooks OAuth Error</h2><p>${result ? result.error : 'Authorization failed'}</p>`);
  }
});

// Heat Map Key Variables Weights Endpoints
app.get('/api/heatmap/weights', (req, res) => {
  try {
    const weights = db.getWeights();
    res.json({ success: true, weights });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/heatmap/weights', auth.requireAdmin, (req, res) => {
  try {
    const newWeights = db.setWeights(req.body.weights || req.body);
    res.json({ success: true, message: 'Heat Map key variables and weighting engine updated.', weights: newWeights });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Cookie-Drop Feedback Loop & Conversion Endpoints
app.get('/api/deliveries/conversions', (req, res) => {
  try {
    const conversions = db.getCookieDropConversions();
    res.json({ success: true, count: conversions.length, conversions });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/deliveries/conversion', auth.requireFieldOrAdmin, (req, res) => {
  try {
    const payload = { ...req.body };
    if (!req.user?.permissions?.canViewRevenue) {
      delete payload.binder_value;
    }
    const conversion = db.addCookieDropConversion(payload);
    res.json({
      success: true,
      message: 'Cookie-drop feedback successfully logged and fed back into Heat Map priority system.',
      conversion,
      priority_boost: 15
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Live HubSpot CRM Matcher & Auto-Assign Sync Endpoint
app.post('/api/integrations/hubspot/sync', auth.requireAdmin, async (req, res) => {
  try {
    const result = await hubspotService.syncHubSpotWithCases(db.getCases());
    db.recomputeScoresAndBuildings(true);
    db.save();
    res.json({
      success: true,
      message: `HubSpot CRM auto-sync complete. Matched ${result.matched} active targets to live HubSpot contact owners.`,
      ...result
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Building Dossier with all attorney and case outreach records
app.get('/api/building/:id', (req, res) => {
  try {
    const data = db.getBuildingOutreach(req.params.id);
    if (!data || !data.building) return res.status(404).json({ success: false, error: 'Building not found' });
    res.json({ success: true, ...data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Update Building Parking & Security Access Notes
app.post('/api/building/:id/access', auth.requireFieldOrAdmin, async (req, res) => {
  try {
    const { parking_notes, security_notes } = req.body;
    const b = await db.updateBuildingAccess(req.params.id, parking_notes, security_notes);
    if (!b) return res.status(404).json({ success: false, error: 'Building not found' });
    res.json({ success: true, message: 'Building access notes updated successfully.', building: b });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Resolve Delivery Data Hold (update physical address, suite, geocode, and release hold)
app.post('/api/building/:id/resolve-hold', auth.requireFieldOrAdmin, async (req, res) => {
  try {
    const updated = await db.resolveBuildingHold(req.params.id, req.body);
    if (!updated) return res.status(404).json({ success: false, error: 'Building not found' });
    res.json({
      success: true,
      message: 'Delivery hold resolved successfully. Building address verified and released for courier dispatch.',
      building: updated
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Export Building Outreach CSV
app.get('/api/building/:id/export-csv', (req, res) => {
  try {
    const data = db.getBuildingOutreach(req.params.id);
    if (!data || !data.building) return res.status(404).send('Building not found');

    const b = data.building;
    const cases = data.cases || [];

    const headers = [
      'Building Name',
      'Building Address',
      'City',
      'Attorney Name',
      'Law Firm',
      'Party Side',
      'Re-Hit Status',
      'Date Contacted',
      'Prior Matter',
      'Docket Number',
      'Case Matter',
      'Court',
      'Presiding Judge',
      'Trial Date',
      'Days Until Trial',
      'Direct Phone',
      'Direct Email',
      'Assigned Rep',
      'CRM Status',
      'Conflict Status'
    ];

    const escapeCsv = (val) => {
      const s = String(val ?? '').replace(/"/g, '""');
      return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s}"` : s;
    };

    const lines = [headers.join(',')];

    cases.forEach(c => {
      lines.push([
        escapeCsv(b.building_name),
        escapeCsv(b.address),
        escapeCsv(b.city),
        escapeCsv(c.lead_attorney),
        escapeCsv(c.firm),
        escapeCsv(c.party_side),
        escapeCsv(c.is_rehit ? 'Yes' : 'No'),
        escapeCsv(c.rehit_date || ''),
        escapeCsv(c.rehit_prior_matter || ''),
        escapeCsv(c.case_id),
        escapeCsv(c.caption),
        escapeCsv(c.court),
        escapeCsv(c.judge),
        escapeCsv(c.trial_date),
        escapeCsv(c.days_until),
        escapeCsv(c.phone),
        escapeCsv(c.email),
        escapeCsv(c.assigned_to || 'Unassigned'),
        escapeCsv(c.hubspot_status || 'New'),
        escapeCsv(c.conflict_flag ? 'Conflict Locked' : 'Clean')
      ].join(','));
    });

    const csvContent = lines.join('\r\n');
    const safeName = (b.building_name || b.building_id).replace(/[^a-zA-Z0-9_-]/g, '_');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="Building_Outreach_${safeName}.csv"`);
    res.send(csvContent);
  } catch (err) {
    res.status(500).send('Error generating CSV: ' + err.message);
  }
});

// Geocode buildings endpoint (Top 100 or All Buildings)
app.post('/api/deliveries/geocode', auth.requireAdmin, async (req, res) => {
  try {
    const scope = req.body && req.body.scope ? req.body.scope : 'top100';
    if (scope === 'all') {
      const stats = await db.startAutoGeocoding();
      res.json({ success: true, message: 'All buildings queued for background geocoding.', ...stats });
    } else {
      const result = await db.geocodeBuildings(scope);
      res.json({ success: true, ...result });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Walkable Distance Clusters ("Park Once, Deliver a Couple")
app.get('/api/deliveries/walkable-clusters', (req, res) => {
  try {
    const city = req.query.city || null;
    const state = req.query.state || 'FL';
    const clusters = db.getWalkableClusters(city, state);
    res.json({ success: true, clusters });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Lead assignment write route (Disabled for strict CRM Read-Only compliance)
app.post('/api/lead/assign', (req, res) => {
  res.status(403).json({
    success: false,
    error: 'Manual assignment disabled. Lead assignments are strictly managed via HubSpot CRM live sync.'
  });
});

// Update Lead Outreach Status
app.post('/api/lead/status', auth.requireFieldOrAdmin, (req, res) => {
  const { case_id, status } = req.body;
  if (!case_id || !status) {
    return res.status(400).json({ success: false, error: 'Missing case_id or status' });
  }
  const ok = db.updateLeadStatus(case_id, status);
  res.json({ success: ok });
});

// Behavior Trial Tendency Analytics
app.get('/api/behavior', (req, res) => {
  try {
    const minClosed = req.query.minClosed !== undefined ? parseInt(req.query.minClosed, 10) : 3;
    const state = req.query.state || 'FL';
    const list = db.getTrialTendency(minClosed, state);
    res.json({ success: true, rows: list });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Geocode Commercial Office Buildings
app.post('/api/deliveries/geocode', auth.requireAdmin, async (req, res) => {
  try {
    const scope = req.body?.scope || 'top100';
    const result = await db.geocodeBuildings(scope);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Judicial Calendar & Analytics
app.get('/api/judges', (req, res) => {
  try {
    const state = req.query.state || 'FL';
    const judges = db.getJudgeAnalytics(state);
    res.json({ success: true, count: judges.length, judges });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Active Trial Cities Endpoint
app.get('/api/cities/active', (req, res) => {
  try {
    const state = req.query.state || 'FL';
    const result = db.getActiveCities(state);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Export Clean Filtered CSV with Contextual Filename
app.get('/api/export/csv', (req, res) => {
  const key = req.query.drillKey || 'outreach';
  const q = req.query.q || '';
  const city = req.query.city || 'ALL';
  const state = req.query.state || 'FL';
  const assignment = req.query.assignment || 'ALL';
  const partySide = req.query.partySide || 'ALL';
  const windowDays = req.query.window || 'ALL';
  const quarter = req.query.quarter || 'ALL';
  const minRevenue = req.query.minRevenue ? parseFloat(req.query.minRevenue) : null;

  const data = db.getDrillData(key, state);
  let rows = data.rows || [];

  // 1. Text Search Filter
  if (q) {
    const qLower = q.toLowerCase().trim();
    rows = rows.filter(r => JSON.stringify(r).toLowerCase().includes(qLower));
  }

  // 2. City Filter
  if (city && city !== 'ALL') {
    const cLower = city.toLowerCase().trim();
    rows = rows.filter(r => (r.trial_city && r.trial_city.toLowerCase() === cLower) || (r.firm_city && r.firm_city.toLowerCase() === cLower) || (r.city && r.city.toLowerCase() === cLower) || (r.division && r.division.toLowerCase() === cLower));
  }

  // 3. Assignment Filter
  if (assignment && assignment !== 'ALL') {
    if (assignment.toUpperCase() === 'UNASSIGNED') {
      rows = rows.filter(r => !r.assigned_to || r.assigned_to === 'Unassigned' || r.hubspot_status === 'Unassigned');
    } else if (assignment.toUpperCase() === 'ASSIGNED') {
      rows = rows.filter(r => r.assigned_to && r.assigned_to !== 'Unassigned' && r.hubspot_status !== 'Unassigned');
    }
  }

  // 4. Party Side Filter
  if (partySide && partySide !== 'ALL') {
    const pUpper = partySide.toUpperCase();
    if (pUpper === 'PLTF' || pUpper === 'PLAINTIFF') {
      rows = rows.filter(r => (r.party_side || '').toLowerCase().includes('plaint'));
    } else if (pUpper === 'DEF' || pUpper === 'DEFENSE') {
      rows = rows.filter(r => (r.party_side || '').toLowerCase().includes('defen'));
    }
  }

  // 5. Time Window Filter
  if (windowDays && windowDays !== 'ALL') {
    const maxDays = parseInt(windowDays, 10);
    if (!isNaN(maxDays)) {
      rows = rows.filter(r => r.days_until !== undefined && r.days_until > 0 && r.days_until <= maxDays);
    }
  }

  // 6. Target Campaign Quarter Filter
  if (quarter && quarter !== 'ALL') {
    const qTarget = String(quarter).trim().toUpperCase();
    rows = rows.filter(r => (r.quarter || '').toUpperCase() === qTarget);
  }

  // 7. Minimum Revenue Filter
  if (minRevenue !== null && !isNaN(minRevenue) && minRevenue > 0) {
    rows = rows.filter(r => (r.ear || r.est_value || 0) >= minRevenue);
  }

  if (!rows.length) {
    return res.status(400).send('No records match the selected export filters.');
  }

  const dateStr = new Date().toISOString().split('T')[0];
  let filenameParts = ['litpulse', key];
  if (assignment !== 'ALL') filenameParts.push(assignment.toLowerCase());
  if (city !== 'ALL') filenameParts.push(city.toLowerCase().replace(/[^a-z0-9]/g, '_'));
  filenameParts.push(dateStr);
  const finalFilename = `${filenameParts.join('_')}.csv`;

  // Building Clusters Export
  if (key === 'deliveries') {
    const headers = [
      'Building ID', 'Building Name', 'Address', 'City', 'Eligible Drops', 'Total Counsel',
      'Firms Count', 'Active Trials', 'Runner Status', 'Parking Notes', 'Security Notes'
    ];
    const csvLines = [headers.join(',')];
    rows.forEach(b => {
      const vals = [
        `"${b.building_id || ''}"`,
        `"${(b.building_name || '').replace(/"/g, '""')}"`,
        `"${(b.address || '').replace(/"/g, '""')}"`,
        `"${b.city || ''}"`,
        `"${b.attorneys_count || b.eligible_drops || 0}"`,
        `"${b.attorneys_count || 0}"`,
        `"${b.firms_count || 0}"`,
        `"${b.active_trials || 0}"`,
        `"${b.runner_status || 'Ready for Drop'}"`,
        `"${(b.parking_notes || '').replace(/"/g, '""')}"`,
        `"${(b.security_notes || '').replace(/"/g, '""')}"`
      ];
      csvLines.push(vals.join(','));
    });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${finalFilename}"`);
    return res.send(csvLines.join('\n'));
  }

  // Judges Export
  const canViewRevenue = Boolean(req.user && req.user.permissions && req.user.permissions.canViewRevenue);
  if (key === 'judges') {
    const headers = canViewRevenue
      ? ['Judge Name', 'Court', 'Division', 'Active Trials', 'Earliest Trial Date', 'High-EAR Matters', 'Total EAR Pipeline ($)', 'Average Priority Score']
      : ['Judge Name', 'Court', 'Division', 'Active Trials', 'Earliest Trial Date', 'Average Priority Score'];
    const csvLines = [headers.join(',')];
    rows.forEach(j => {
      const vals = canViewRevenue
        ? [
            `"${(j.judge_name || '').replace(/"/g, '""')}"`,
            `"${j.court || 'S.D. Fla.'}"`,
            `"${j.division || ''}"`,
            `"${j.active_trials || 0}"`,
            `"${j.earliest_trial || 'TBD'}"`,
            `"${j.high_ear_cases || 0}"`,
            `"${j.total_ear || 0}"`,
            `"${j.avg_priority || 70}"`
          ]
        : [
            `"${(j.judge_name || '').replace(/"/g, '""')}"`,
            `"${j.court || 'S.D. Fla.'}"`,
            `"${j.division || ''}"`,
            `"${j.active_trials || 0}"`,
            `"${j.earliest_trial || 'TBD'}"`,
            `"${j.avg_priority || 70}"`
          ];
      csvLines.push(vals.join(','));
    });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${finalFilename}"`);
    return res.send(csvLines.join('\n'));
  }

  // Standard Cases / Attorney Outreach Export
  const headers = canViewRevenue
    ? [
        'Target ID', 'Party Side', 'Case ID', 'Caption', 'Lead Attorney', 'Firm', 'Case Outcome', 'Re-Hit Status', 'Date Contacted', 'Prior Matter', 'Firm Address', 'Firm City', 'Trial City', 'Court',
        'Division', 'Judge', 'Trial Date', 'Days Until', 'Priority Score', 'EAR ($)',
        'Trial Probability (%)', 'Direct Phone', 'Direct Email', 'Assigned To', 'CRM Status',
        'Notes'
      ]
    : [
        'Target ID', 'Party Side', 'Case ID', 'Caption', 'Lead Attorney', 'Firm', 'Case Outcome', 'Re-Hit Status', 'Date Contacted', 'Prior Matter', 'Firm Address', 'Firm City', 'Trial City', 'Court',
        'Division', 'Judge', 'Trial Date', 'Days Until', 'Priority Score',
        'Trial Probability (%)', 'Direct Phone', 'Direct Email', 'Assigned To', 'CRM Status',
        'Notes'
      ];
  const csvLines = [headers.join(',')];

  rows.forEach(r => {
    const vals = [
      `"${r.target_id || r.case_id || ''}"`,
      `"${r.party_side || 'Plaintiff'}"`,
      `"${r.case_id || ''}"`,
      `"${(r.caption || '').replace(/"/g, '""')}"`,
      `"${(r.lead_attorney || '').replace(/"/g, '""')}"`,
      `"${(r.firm || '').replace(/"/g, '""')}"`,
      `"${(r.outcome || '').replace(/"/g, '""')}"`,
      `"${r.is_rehit ? 'Yes' : 'No'}"`,
      `"${(r.rehit_date || '').replace(/"/g, '""')}"`,
      `"${(r.rehit_prior_matter || '').replace(/"/g, '""')}"`,
      `"${(r.address || '').replace(/"/g, '""')}"`,
      `"${r.firm_city || r.city || ''}"`,
      `"${r.trial_city || r.division || ''}"`,
      `"${r.court || 'S.D. Fla.'}"`,
      `"${r.division || ''}"`,
      `"${(r.judge || '').replace(/"/g, '""')}"`,
      `"${r.trial_date || ''}"`,
      `"${r.days_until !== undefined ? r.days_until : ''}"`,
      `"${r.priority_score || ''}"`
    ];
    if (canViewRevenue) {
      vals.push(`"${r.ear || r.est_value || ''}"`);
    }
    vals.push(
      `"${r.print_likelihood ? r.print_likelihood + '%' : ''}"`,
      `"${r.phone || ''}"`,
      `"${r.email || ''}"`,
      `"${r.assigned_to || 'Unassigned'}"`,
      `"${r.hubspot_status || 'New'}"`,
      `"${(r.notes || '').replace(/"/g, '""')}"`
    );
    csvLines.push(vals.join(','));
  });

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="${finalFilename}"`);
  res.send(csvLines.join('\n'));
});

// Start Server
app.listen(PORT, async () => {
  console.log(`LitPulse OS running on http://localhost:${PORT}`);
  if (global.gc) {
    try {
      global.gc();
      const mem = process.memoryUsage();
      console.log(`[Memory Profile] Cold boot complete: RSS ${Math.round(mem.rss / 1024 / 1024)}MB, Heap ${Math.round(mem.heapUsed / 1024 / 1024)}MB`);
    } catch (_) {}
  }
});
