const path = require('path');
const fs = require('fs');

function decodeEntities(s){
  return String(s)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => {
      const cp = parseInt(h, 16);
      return (cp >= 0 && cp <= 0x10FFFF) ? String.fromCodePoint(cp) : m;
    })
    .replace(/&#(\d+);/g, (m, d) => {
      const cp = +d;
      return (cp >= 0 && cp <= 0x10FFFF) ? String.fromCodePoint(cp) : m;
    })
    .replace(/&amp;/gi, '&');
}

function fmtLocalDate(d){
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function htmlCellToText(html){
  let s = String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p[^>]*>/gi, '\n')
    .replace(/<\/?p[^>]*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = decodeEntities(s);
  return s.split('\n').map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n').trim();
}

// 把 HTML 表格转成 { rows, merges }（支持 colspan / rowspan；mammoth 兜底路径用）
function parseHtmlTables(html){
  const tables = [];
  const tRe = /<table[^>]*>([\s\S]*?)<\/table>/gi;
  let tm;
  while((tm = tRe.exec(html))){
    const body = tm[1];
    const rows = [];
    const merges = [];
    const occupied = [];
    const rRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let rm;
    while((rm = rRe.exec(body))){
      const rIdx = rows.length;
      const row = [];
      const cRe = /<t[dh]([^>]*)>([\s\S]*?)<\/t[dh]>/gi;
      let cm;
      let col = 0;
      while((cm = cRe.exec(rm[1]))){
        const attrs = cm[1] || '';
        const csM = attrs.match(/colspan\s*=\s*["']?(\d+)/i);
        const rsM = attrs.match(/rowspan\s*=\s*["']?(\d+)/i);
        const cs = Math.max(1, csM ? +csM[1] : 1);
        const rs = Math.max(1, rsM ? +rsM[1] : 1);
        while(occupied[rIdx] && occupied[rIdx][col]) col++;
        const text = htmlCellToText(cm[2]);
        row[col] = text;
        for(let dr = 0; dr < rs; dr++){
          occupied[rIdx + dr] = occupied[rIdx + dr] || [];
          for(let dc = 0; dc < cs; dc++) occupied[rIdx + dr][col + dc] = true;
        }
        if(cs > 1 || rs > 1) merges.push({ r1: rIdx, c1: col, r2: rIdx + rs - 1, c2: col + cs - 1 });
        col += cs;
      }
      rows.push(row);
    }
    const norm = cleanTable(rows, merges);
    if(norm.rows.length) tables.push(norm);
  }
  return tables;
}

// 统一收尾：补空列、去掉尾部空行/空列，并把合并区域裁到有效范围内
function cleanTable(rows, merges){
  const out = (rows || []).map(r => (r || []).map(v => {
    if(v == null) return '';
    if(v instanceof Date && !isNaN(v.getTime())) return fmtLocalDate(v);
    return String(v).replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').trim();
  }));
  while(out.length && out[out.length - 1].every(v => v === '')) out.pop();
  let width = 0;
  for(const row of out){ for(let c = 0; c < row.length; c++){ if(row[c] !== '' && c + 1 > width) width = c + 1; } }
  for(const row of out){ for(let c = 0; c < width; c++){ if(row[c] == null) row[c] = ''; } row.length = Math.min(row.length, width); }
  const ms = [];
  for(const m of (merges || [])){
    if(out.length === 0 || width === 0) break;
    const r1 = Math.max(0, m.r1 | 0), c1 = Math.max(0, m.c1 | 0);
    const r2 = Math.min(out.length - 1, m.r2 == null ? r1 : m.r2);
    const c2 = Math.min(width - 1, m.c2 == null ? c1 : m.c2);
    if(r2 > r1 || c2 > c1) ms.push({ r1, c1, r2, c2 });
  }
  return { rows: out, merges: ms };
}

function cleanRows(rows){
  return cleanTable(rows, []).rows;
}

// ===== 表格：按单元格对象读取，保留合并单元格 / 真实起始行 / 隐藏行列 / 精确日期标准化 =====
function isExcelDateFormat(z){
  const s = String(z || '').replace(/\[[^\]]*\]/g, '').replace(/"[^"]*"/g, '').replace(/\\./g, '');
  if(!s || /General/i.test(s)) return false;
  if(/\b(USD|RMB|CNY|EUR|GBP|JPY|HKD)\b/i.test(s)) return false;
  const cleaned = s.replace(/[0#]+(?:\.[0#]+)?e[+-]?[0#]+/gi, '');
  if(!/[ymd]/i.test(cleaned)) return false;
  return !/^[0#.,%\sE+\-()]+$/.test(cleaned);
}
function formatExcelDateCode(dc){
  if(!dc || !dc.y || !dc.m || !dc.d) return '';
  if(dc.y < 1900 || dc.y > 2200 || dc.m < 1 || dc.m > 12 || dc.d < 1 || dc.d > 31) return '';
  return String(dc.y) + '-' + String(dc.m).padStart(2, '0') + '-' + String(dc.d).padStart(2, '0');
}
function parseSpreadsheet(filePath){
  const XLSX = require('xlsx');
  const wb = XLSX.readFile(filePath, { cellDates: false, cellNF: true, cellStyles: true });
  const date1904 = !!(wb && wb.Workbook && wb.Workbook.WBProps && wb.Workbook.WBProps.date1904);
  const sheets = [];
  for(const name of wb.SheetNames){
    const ws = wb.Sheets[name];
    if(!ws || !ws['!ref']) continue;
    const range = XLSX.utils.decode_range(ws['!ref']);
    const r0 = range.s.r, c0 = range.s.c;
    const rEnd = Math.min(range.e.r, r0 + 4999);
    const cEnd = Math.min(range.e.c, c0 + 199);
    const rows = [];
    for(let r = r0; r <= rEnd; r++){
      const row = [];
      for(let c = c0; c <= cEnd; c++){
        const cell = ws[XLSX.utils.encode_cell({ r: r, c: c })];
        let txt = '';
        if(cell){
          const shortUsDate = cell.w != null && /^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(String(cell.w).trim());
          if(cell.t === 'd' && cell.v instanceof Date && !isNaN(cell.v.getTime())){
            txt = fmtLocalDate(cell.v);
          } else if(cell.t === 'n' && typeof cell.v === 'number' && isFinite(cell.v) && cell.v > 0 && (isExcelDateFormat(cell.z) || shortUsDate)){
            const dc = XLSX.SSF && XLSX.SSF.parse_date_code ? XLSX.SSF.parse_date_code(cell.v, { date1904 }) : null;
            const isoD = formatExcelDateCode(dc);
            txt = isoD || (cell.w != null ? String(cell.w) : String(cell.v));
          } else if(cell.w != null){
            txt = String(cell.w);
          } else if(cell.v != null){
            txt = String(cell.v);
          }
        }
        row.push(txt.replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n').trim());
      }
      rows.push(row);
    }
    const mergesRaw = (ws['!merges'] || []).map(m => ({
      r1: m.s.r - r0, c1: m.s.c - c0, r2: m.e.r - r0, c2: m.e.c - c0
    }));
    const cleaned = cleanTable(rows, mergesRaw);
    if(!cleaned.rows.length) continue;
    const hiddenRows = [], hiddenCols = [];
    if(Array.isArray(ws['!rows'])){
      for(let r = 0; r < cleaned.rows.length; r++){
        const info = ws['!rows'][r0 + r];
        if(info && info.hidden) hiddenRows.push(r);
      }
    }
    if(Array.isArray(ws['!cols'])){
      const width = cleaned.rows[0] ? cleaned.rows[0].length : 0;
      for(let c = 0; c < width; c++){
        const info = ws['!cols'][c0 + c];
        if(info && info.hidden) hiddenCols.push(c);
      }
    }
    sheets.push({ name, rowStart: r0, colStart: c0, rows: cleaned.rows, merges: cleaned.merges, hiddenRows, hiddenCols });
  }
  return sheets;
}

// ===== DOCX：直读 OOXML（word/document.xml），保留合并（gridSpan / vMerge）、段落与表格顺序 =====
function xmlLocalName(name){
  const s = String(name || '');
  const i = s.indexOf(':');
  return i >= 0 ? s.slice(i + 1) : s;
}

function findXmlTagEnd(s, pos){
  let q = '';
  for(let i = pos; i < s.length; i++){
    const ch = s[i];
    if(q){ if(ch === q) q = ''; }
    else if(ch === '"' || ch === "'") q = ch;
    else if(ch === '>') return i;
  }
  return s.length;
}

// 轻量 XML → 节点树：{ n: 本地名, a: {本地属性名: 值}, c: [子节点 | 文本] }
function parseXml(xml){
  const root = { n: '#root', a: {}, c: [] };
  const stack = [root];
  const s = String(xml || '');
  const len = s.length;
  let i = 0;
  const pushText = txt => {
    if(!txt) return;
    const parent = stack[stack.length - 1];
    parent.c.push(decodeEntities(txt));
  };
  while(i < len){
    const lt = s.indexOf('<', i);
    if(lt < 0){ pushText(s.slice(i)); break; }
    if(lt > i) pushText(s.slice(i, lt));
    if(s.startsWith('<!--', lt)){
      const e = s.indexOf('-->', lt + 4);
      i = e < 0 ? len : e + 3;
      continue;
    }
    if(s.startsWith('<![CDATA[', lt)){
      const e = s.indexOf(']]>', lt + 9);
      pushText(s.slice(lt + 9, e < 0 ? len : e));
      i = e < 0 ? len : e + 3;
      continue;
    }
    if(s.startsWith('<?', lt)){
      const e = s.indexOf('?>', lt + 2);
      i = e < 0 ? len : e + 2;
      continue;
    }
    if(s.startsWith('<!', lt)){
      const e = s.indexOf('>', lt + 2);
      i = e < 0 ? len : e + 1;
      continue;
    }
    const gt = findXmlTagEnd(s, lt + 1);
    const raw = s.slice(lt + 1, gt);
    if(raw[0] === '/'){
      const name = xmlLocalName(raw.slice(1).trim());
      for(let k = stack.length - 1; k > 0; k--){
        if(stack[k].n === name){ stack.length = k; break; }
      }
    } else {
      const selfClose = /\/\s*$/.test(raw);
      const body = selfClose ? raw.replace(/\/\s*$/, '') : raw;
      const m = body.match(/^([^\s>]+)/);
      if(m){
        const name = xmlLocalName(m[1]);
        const attrs = {};
        const attrRe = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
        const attrStr = body.slice(m[0].length);
        let am;
        while((am = attrRe.exec(attrStr))){
          attrs[xmlLocalName(am[1])] = decodeEntities(am[2] != null ? am[2] : am[3]);
        }
        const node = { n: name, a: attrs, c: [] };
        stack[stack.length - 1].c.push(node);
        if(!selfClose) stack.push(node);
      }
    }
    i = gt + 1;
  }
  return root;
}

function xmlKids(node, name){
  if(!node || !node.c) return [];
  return node.c.filter(x => typeof x !== 'string' && (!name || x.n === name));
}
function xmlFirst(node, name){ return xmlKids(node, name)[0] || null; }
function xmlAttr(node, name){ return node && node.a && node.a[name] != null ? node.a[name] : ''; }
function xmlFind(node, name){
  if(!node) return null;
  if(node.n === name) return node;
  for(const ch of (node.c || [])){
    if(typeof ch === 'string') continue;
    const r = xmlFind(ch, name);
    if(r) return r;
  }
  return null;
}

function docxParaText(p){
  let out = '';
  (function walk(n){
    for(const ch of (n.c || [])){
      if(typeof ch === 'string') continue;
      if(ch.n === 't'){ for(const t of ch.c) if(typeof t === 'string') out += t; continue; }
      if(ch.n === 'tab'){ out += '\t'; continue; }
      if(ch.n === 'br' || ch.n === 'cr'){ out += '\n'; continue; }
      if(ch.n === 'delText' || ch.n === 'instrText' || ch.n === 'pPr' || ch.n === 'rPr' || ch.n === 'tbl' || ch.n === 'drawing' || ch.n === 'pict') continue;
      walk(ch);
    }
  })(p);
  return out;
}

function docxParaStyle(p){
  const pPr = xmlFirst(p, 'pPr');
  if(!pPr) return '';
  const ps = xmlFirst(pPr, 'pStyle');
  return ps ? xmlAttr(ps, 'val') : '';
}
function docxParaIsHeading(p, style){
  if(style && (/^Heading/i.test(style) || /^标题\s*\d/.test(style) || style === 'Title')) return true;
  const pPr = xmlFirst(p, 'pPr');
  if(pPr && xmlFirst(pPr, 'outlineLvl')) return true;
  return false;
}
function docxCleanText(s){
  return String(s || '').replace(/\u00a0/g, ' ').split('\n').map(x => x.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).join('\n').trim();
}

function docxCollectRows(node, out){
  for(const ch of (node.c || [])){
    if(typeof ch === 'string') continue;
    if(ch.n === 'tr') out.push(ch);
    else if(ch.n === 'sdt'){ const sc = xmlFirst(ch, 'sdtContent'); if(sc) docxCollectRows(sc, out); }
    else if(ch.n === 'customXml' || ch.n === 'ins' || ch.n === 'smartTag') docxCollectRows(ch, out);
  }
}
function docxCollectCells(node, out){
  for(const ch of (node.c || [])){
    if(typeof ch === 'string') continue;
    if(ch.n === 'tc') out.push(ch);
    else if(ch.n === 'sdt'){ const sc = xmlFirst(ch, 'sdtContent'); if(sc) docxCollectCells(sc, out); }
    else if(ch.n === 'customXml' || ch.n === 'ins' || ch.n === 'smartTag') docxCollectCells(ch, out);
  }
}

function docxCellText(tc){
  const lines = [];
  (function walk(n){
    for(const ch of (n.c || [])){
      if(typeof ch === 'string') continue;
      if(ch.n === 'p'){
        const t = docxCleanText(docxParaText(ch));
        if(t) lines.push(t);
      } else if(ch.n === 'tbl'){
        const nt = parseDocxTableNode(ch);
        for(const r of nt.rows){
          const line = r.filter(Boolean).join(' ').trim();
          if(line) lines.push(line);
        }
      } else if(ch.n === 'sdt'){
        const sc = xmlFirst(ch, 'sdtContent');
        if(sc) walk(sc);
      } else if(ch.n === 'customXml' || ch.n === 'ins' || ch.n === 'smartTag'){
        walk(ch);
      }
    }
  })(tc);
  return lines.join('\n').trim();
}

function parseDocxTableNode(tbl){
  const trs = [];
  docxCollectRows(tbl, trs);
  const rows = [];
  const merges = [];
  const vOpen = {};
  for(const tr of trs){
    const rIdx = rows.length;
    const row = [];
    let col = 0;
    const trPr = xmlFirst(tr, 'trPr');
    if(trPr){
      const gb = xmlFirst(trPr, 'gridBefore');
      if(gb) col += (+xmlAttr(gb, 'val') || 0);
    }
    const tcs = [];
    docxCollectCells(tr, tcs);
    for(const tc of tcs){
      const tcPr = xmlFirst(tc, 'tcPr') || { c: [] };
      const gs = xmlFirst(tcPr, 'gridSpan');
      const span = Math.max(1, (+xmlAttr(gs, 'val')) || 1);
      const vm = xmlFirst(tcPr, 'vMerge');
      const vState = vm ? (xmlAttr(vm, 'val') === 'restart' ? 'restart' : 'continue') : '';
      const text = docxCellText(tc);
      while(row.length < col) row.push('');
      if(vState === 'continue' && vOpen[col]){
        const mg = vOpen[col];
        if(rIdx > mg.r2) mg.r2 = rIdx;
        // 被合并覆盖的单元格保持空（合并原点才有值）
        for(let k = 0; k < span; k++){ if(row[col + k] == null) row[col + k] = ''; }
      } else {
        row[col] = text;
        for(let k = 1; k < span; k++) row[col + k] = '';
        if(vState === 'restart'){
          const mg = { r1: rIdx, c1: col, r2: rIdx, c2: col + span - 1 };
          merges.push(mg);
          vOpen[col] = mg;
        } else {
          if(span > 1) merges.push({ r1: rIdx, c1: col, r2: rIdx, c2: col + span - 1 });
          delete vOpen[col];
        }
      }
      col += span;
    }
    rows.push(row);
  }
  return cleanTable(rows, merges);
}

function parseDocxXml(xml, onlyText){
  const tree = parseXml(xml);
  const body = xmlFind(tree, 'body') || xmlFind(tree, 'document') || tree;
  const tables = [];
  const blocks = [];
  const pushPara = (p) => {
    const text = docxCleanText(docxParaText(p));
    if(!text) return;
    const style = docxParaStyle(p);
    blocks.push({ type: 'p', text: text, style: style, heading: docxParaIsHeading(p, style) });
  };
  const walk = (node) => {
    for(const ch of (node.c || [])){
      if(typeof ch === 'string') continue;
      if(ch.n === 'p'){ pushPara(ch); }
      else if(ch.n === 'tbl'){
        const t = parseDocxTableNode(ch);
        if(onlyText){
          for(const r of t.rows){
            const line = r.filter(Boolean).join(' ').trim();
            if(line) blocks.push({ type: 'p', text: line, style: '', heading: false });
          }
        } else if(t.rows.length){
          const idx = tables.length;
          tables.push(t);
          blocks.push({ type: 'table', idx: idx });
        }
      } else if(ch.n === 'sdt'){
        const sc = xmlFirst(ch, 'sdtContent');
        if(sc) walk(sc);
      } else if(ch.n === 'customXml' || ch.n === 'ins' || ch.n === 'smartTag' || ch.n === 'document' || ch.n === 'hdr' || ch.n === 'ftr' || ch.n === 'body'){
        walk(ch);
      }
    }
  };
  walk(body);
  const parts = [];
  for(const b of blocks){
    if(b.type === 'p') parts.push(b.text);
    else if(tables[b.idx]) parts.push(tables[b.idx].rows.map(r => r.filter(Boolean).join('\t')).join('\n'));
  }
  const text = parts.join('\n').replace(/\u00a0/g, ' ').trim();
  return { tables, blocks, text, metaText: '' };
}

async function parseDocxByMammoth(filePath){
  const mammoth = require('mammoth');
  const htmlRes = await mammoth.convertToHtml({ path: filePath });
  const html = htmlRes.value || '';
  const tables = parseHtmlTables(html);
  const textRes = await mammoth.extractRawText({ path: filePath });
  const text = String(textRes.value || '').replace(/\u00a0/g, ' ').trim();
  const blocks = tables.map((t, i) => ({ type: 'table', idx: i }));
  return { tables, blocks, text, metaText: '' };
}

async function parseDocx(filePath){
  try{
    const JSZip = require('jszip');
    const buf = fs.readFileSync(filePath);
    const zip = await JSZip.loadAsync(buf);
    const docFile = zip.file('word/document.xml');
    if(!docFile) throw new Error('missing word/document.xml');
    const xml = await docFile.async('string');
    const model = parseDocxXml(xml);
    if(!model.tables.length && !model.text) throw new Error('empty docx');
    const metas = [];
    const hfNames = Object.keys(zip.files).filter(n => /^word\/(header|footer)\d*\.xml$/i.test(n));
    for(const n of hfNames){
      try{
        const x = await zip.file(n).async('string');
        const m = parseDocxXml(x, true);
        if(m.text) metas.push(m.text.replace(/\s+/g, ' ').trim());
      }catch(e){}
    }
    model.metaText = metas.filter(Boolean).join(' ');
    return model;
  }catch(e){
    return await parseDocxByMammoth(filePath);
  }
}

async function parseImportFile(filePath){
  const ext = path.extname(filePath || '').toLowerCase();
  const fileName = path.basename(filePath || '');
  if(ext === '.xls' || ext === '.xlsx' || ext === '.csv'){
    const sheets = parseSpreadsheet(filePath);
    if(!sheets.length) throw new Error('文件里没有读到任何表格内容');
    return { kind: 'table', fileName, sheets };
  }
  if(ext === '.docx'){
    const r = await parseDocx(filePath);
    if(!r.tables.length && !r.text) throw new Error('Word 文档里没有读到文字或表格');
    return { kind: 'docx', fileName, tables: r.tables, blocks: r.blocks || [], text: r.text, metaText: r.metaText || '' };
  }
  if(ext === '.doc'){
    throw new Error('暂不支持旧版 .doc，请先在 Word / WPS 里“另存为 .docx”后再导入');
  }
  throw new Error('暂不支持该文件类型（支持 .xls / .xlsx / .csv / .docx）');
}

module.exports = {
  parseImportFile, parseSpreadsheet, parseDocx, parseDocxXml, parseHtmlTables,
  decodeEntities, htmlCellToText, cleanRows, parseXml
};
