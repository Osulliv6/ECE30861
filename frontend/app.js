import { API_BASE_URL, REQUEST_TIMEOUT_MS } from './config.js';
import { ApiError, normalizeBaseUrl, parseFormats, acceptedTypes, validateFile, parseReport, parseRepairPreview, parseRemediation, base64ToBytes, requestJson, describeLocation, reportToCsv } from './core.js';
import { sampleIssues, sampleClean } from './samples.js';
const $ = id => document.getElementById(id);
const state = {base:API_BASE_URL,formats:null,file:null,report:null,busy:false,controller:null,connectionController:null,requestId:0,sample:false,documentName:'',level:'AA',interval:null,repair:null,previewToken:null};
function announce(message) { $('announcer').textContent = message; }
function showError(element,error) { element.textContent = error.message || String(error); element.hidden = false; }
function notice(error) {
  $('notice').replaceChildren();
  const title=document.createElement('strong'); title.textContent = error.code === 'PROCESSING_PENDING' ? 'Report not yet available' : 'Check could not be completed';
  const body=document.createElement('span'); body.textContent=error.message;
  $('notice').append(title,body); $('notice').hidden=false; announce(error.message);
}
function clearPreview() {
  state.previewToken = null;
  $('repair-preview').hidden = true;
  $('preview-changes').replaceChildren();
  $('apply-repairs').disabled = true;
}
function clearRepair() {
  state.repair = null;
  $('repair').hidden = true;
  $('repair-before').open = false;
  $('repair-before-findings').replaceChildren();
}
function clearReport() { clearPreview();clearRepair();state.report=null;state.sample=false;$('report').hidden=true;$('export-button').hidden=true;$('csv-button').hidden=true;$('empty-state').hidden=false;$('notice').hidden=true;$('findings').replaceChildren(); }
function refreshButton() {
  $('analyze-button').disabled=$('repair-button').disabled=state.busy || !state.formats || !state.file;
  $('action-hint').textContent=state.busy?'Your document is being processed.':!state.formats?'Connect the analysis service to start a check.':!state.file?'Choose a supported document to start.':'Ready to check. Suggested fixes will appear in the report.';
}
function setBusy(busy) {
  state.busy=busy;
  $('progress').hidden=!busy;
  document.querySelector('.results-section').setAttribute('aria-busy',String(busy));
  $('cancel-button').hidden=!busy;$('analyze-button').hidden=busy;$('repair-button').hidden=busy;
  ['file-input','remove-file','wcag-level','repair-language','repair-title','sample-issues','sample-clean','connect'].forEach(id=>$(id).disabled=busy);
  $('decline-repairs').disabled = busy;
  for (const checkbox of $('preview-changes').querySelectorAll('input')) checkbox.disabled = busy;
  $('apply-repairs').disabled = busy || !$('preview-changes').querySelector('input:checked');
  $('drop-zone').style.pointerEvents=busy?'none':'';
  if(busy) {
    $('empty-state').hidden=true;const start=Date.now();$('elapsed').textContent='0 seconds elapsed';
    state.interval=setInterval(()=>$('elapsed').textContent=`${Math.floor((Date.now()-start)/1000)} seconds elapsed`,1000);
  } else { clearInterval(state.interval);refreshButton(); }
}
function chooseFile(file) {
  if(state.busy) return;
  clearReport();$('file-error').hidden=true;state.file=null;$('file-summary').hidden=true;
  if(!state.formats){showError($('file-error'),new Error('Connect the service before choosing a document.'));$('file-input').value='';refreshButton();return;}
  try {
    validateFile(file,state.formats);state.file=file;
    $('file-name').textContent=file.name;$('file-meta').textContent=file.size<1_000_000?`${(file.size/1000).toFixed(1)} KB`:`${(file.size/1_000_000).toFixed(2)} MB`;
    $('file-summary').hidden=false;announce(`${file.name} selected.`);
  } catch(e){showError($('file-error'),e);$('file-input').value='';announce(e.message);}
  refreshButton();
}
$('file-input').addEventListener('change',()=>chooseFile($('file-input').files[0]));
$('remove-file').addEventListener('click',()=>{state.file=null;$('file-input').value='';$('file-summary').hidden=true;$('file-error').hidden=true;clearReport();refreshButton();$('file-input').focus();});
for (const type of ['dragenter','dragover']) $('drop-zone').addEventListener(type,e=>{e.preventDefault();if(!state.busy)$('drop-zone').classList.add('dragging');});
for (const type of ['dragleave','drop']) $('drop-zone').addEventListener(type,e=>{e.preventDefault();$('drop-zone').classList.remove('dragging');});
$('drop-zone').addEventListener('drop',e=>{
  if(state.busy)return;
  if(e.dataTransfer.files.length!==1){showError($('file-error'),new Error('Choose one document at a time.'));announce('Choose one document at a time.');return;}
  $('file-input').value='';chooseFile(e.dataTransfer.files[0]);
});
// Prevent accidentally navigating to a dropped document outside the upload target.
window.addEventListener('dragover',e=>e.preventDefault());window.addEventListener('drop',e=>e.preventDefault());
function addText(parent,tag,className,text) { const el=document.createElement(tag);el.className=className;el.textContent=text;parent.append(el);return el; }
function renderFindings() {
  const filter=$('severity-filter').value, criterion=$('criterion-filter').value;
  const issues=state.report.issues.filter(x=>(filter==='all' || x.severity===filter) && (criterion==='all' || x.wcag_criterion===criterion));
  $('findings').replaceChildren();$('filter-count').textContent=`${issues.length} of ${state.report.issues.length}`;
  if(!issues.length && state.report.issues.length) addText($('findings'),'p','no-findings','No findings match these filters. Choose All findings and All criteria to see the complete report.');
  for(const issue of issues){
    const article=document.createElement('article');article.className='finding';
    const meta=document.createElement('div');meta.className='finding-meta';
    addText(meta,'span',`severity ${issue.severity}`,issue.severity);
    addText(meta,'span','criterion',`WCAG ${issue.wcag_criterion}`);article.append(meta);
    addText(article,'h4','',issue.description);
    addText(article,'p','location',describeLocation(issue.location).join('\n'));
    addText(article,'p','fix-label','Suggested fix');addText(article,'p','fix',issue.suggested_fix);
    $('findings').append(article);
  }
}
function renderReport(report,{sample=false,name=state.documentName,level=state.level}={}){
  state.report=report;state.sample=sample;state.documentName=name;state.level=level;
  $('empty-state').hidden=true;$('notice').hidden=true;$('report').hidden=false;$('export-button').hidden=false;$('csv-button').hidden=false;
  $('sample-banner').hidden=!sample;$('sample-reset').hidden=!sample;
  $('report-label').textContent=sample?'EXAMPLE REVIEW':'COMPLETED REVIEW';
  const n=report.issues.length;
  const reviewNotes=report.review_notes ?? [];
  $('report-title').textContent=n?`${n} ${n===1?'finding':'findings'} to review`:(reviewNotes.length?'Manual PDF review needed':'No supported violations detected');
  $('issue-count').textContent=n;$('report-document').textContent=`${name} · WCAG 2.1 ${level}`;
  const message = n === 0 ? 'No supported violations were detected within the checks performed. This does not certify full ADA or WCAG compliance.' : report.message;
  $('report-message').hidden=!message;$('report-message').textContent=typeof message==='string'?message:'';
  $('manual-review').hidden=reviewNotes.length===0;
  $('manual-review-notes').replaceChildren(...reviewNotes.map(note=>{
    const item=document.createElement('li');
    addText(item,'strong','',`Page ${note.page}. ${note.description}`);
    addText(item,'p','fix',note.suggested_fix);
    return item;
  }));
  // Criterion options reflect only the criteria present in this report, in WCAG order.
  const criteria=[...new Set(report.issues.map(i=>i.wcag_criterion))].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true}));
  $('criterion-filter').replaceChildren(new Option('All criteria','all'),...criteria.map(c=>new Option(`WCAG ${c}`,c)));
  $('filter-bar').hidden=n===0;$('severity-filter').value='all';$('criterion-filter').value='all';renderFindings();
  announce(`${sample?'Sample report. ':''}${n?`${n} findings to review.`:'No supported violations detected. This does not certify full compliance.'}${reviewNotes.length?` ${reviewNotes.length} manual review ${reviewNotes.length===1?'note':'notes'}.`:''}`);
  $('report-title').focus();
}
for (const id of ['severity-filter','criterion-filter']) $(id).addEventListener('change',()=>{renderFindings();announce($('filter-count').textContent+' findings shown.');});
$('sample-issues').addEventListener('click',()=>renderReport(sampleIssues,{sample:true,name:'Example course handout.pdf',level:'AA'}));
$('sample-clean').addEventListener('click',()=>renderReport(sampleClean,{sample:true,name:'Example course handout.pdf',level:'AA'}));
$('sample-reset').addEventListener('click',()=>{clearReport();$('sample-issues').focus();});
$('wcag-level').addEventListener('change',clearReport);
for (const id of ['repair-language', 'repair-title']) $(id).addEventListener('input',clearPreview);

async function submitDocument(mode) {
  const repair = Boolean(mode);
  const selected = mode === 'apply'
    ? [...$('preview-changes').querySelectorAll('input:checked')].map(input => input.value)
    : null;
  if (mode === 'apply' && !selected.length) return;
  if(state.busy)return;$('file-error').hidden=true;
  try { if(!state.formats)throw new ApiError('Connect the service before starting a check.');validateFile(state.file,state.formats); } catch(error){showError($('file-error'),error);return;}
  $('notice').hidden=true;
  const context = {name:state.file.name, level:$('wcag-level').value};
  const body=new FormData();body.append('file',state.file,state.file.name);body.append('wcag_level',context.level);
  if (repair) {
    body.append('repair_mode', mode);
    for (const field of ['language', 'title']) {
      const value = $(`repair-${field}`).value.trim();
      if (value) body.append(field, value);
    }
    if (selected) body.append('selected_changes', JSON.stringify(selected));
    if (selected) body.append('preview_token', state.previewToken || '');
  }
  const id=++state.requestId;state.controller=new AbortController();setBusy(true);announce(mode === 'preview' ? 'Preparing repair preview.' : mode === 'apply' ? 'Applying selected edits.' : 'Check started. Waiting for the service.');
  try {
    const data=await requestJson(state.base,repair?'/remediate':'/analyze',{method:'POST',body,signal:state.controller.signal,timeoutMs:REQUEST_TIMEOUT_MS});
    if(id!==state.requestId)return;
    if (mode === 'preview') {
      const preview = parseRepairPreview(data);
      setBusy(false);
      state.controller = null;
      clearRepair();
      renderReport({issues:preview.issues_before,message:'Review proposed edits before applying them.',
        ...(preview.review_notes_before ? {review_notes:preview.review_notes_before} : {})}, context);
      state.previewToken = preview.preview_token;
      renderPreview(preview.changes);
      return;
    }
    const result=repair?parseRemediation(data):null;
    const report=repair?{issues:result.issues_after,message:result.message,...(result.review_notes?{review_notes:result.review_notes}:{})}:parseReport(data);
    setBusy(false);state.controller=null;
    clearPreview();clearRepair();renderReport(report, context);
    if(result)renderRepair(result);
  } catch(error){
    if(id!==state.requestId)return;
    setBusy(false);state.controller=null;
    if (mode === 'apply' && error.code === 'INVALID_SELECTION') clearPreview();
    notice(error);
    $(mode === 'apply' && state.previewToken ? 'apply-repairs' : repair ? 'repair-button' : 'analyze-button').focus();
  }
}
function renderPreview(changes) {
  const list = $('preview-changes');
  const items = document.createDocumentFragment();
  for (const change of changes) {
    const item = document.createElement('li');
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.value = change.id;
    label.append(checkbox, ` WCAG ${change.wcag_criterion} · ${change.description}`);
    item.append(label);
    if (change.needs_review) addText(label,'span','review','Review');
    if (change.location?.snippet) addText(item,'p','fix',change.location.snippet);
    addText(item,'p','fix',`Before: ${change.before ?? 'None'}`);
    addText(item,'p','fix',`After: ${change.after ?? 'Removed'}`);
    items.append(item);
  }
  list.replaceChildren(items);
  const summary = changes.length ? 'Select the edits to apply. Unselected edits will be left out.' : 'No edits available for this document and WCAG level.';
  $('preview-summary').textContent = summary;
  $('repair-preview').hidden = false;
  $('preview-heading').tabIndex = -1;
  $('preview-heading').focus();
  announce(summary);
}

function renderRepair(result){
  state.repair=result;
  const n=result.changes.length;
  $('report-title').textContent=result.issues_after.length?`${result.issues_after.length} ${result.issues_after.length===1?'finding remains':'findings remain'} after repair`:'No supported violations remain after repair';
  $('repair-summary').textContent=n?`${n} ${n===1?'change was':'changes were'} made. Findings went from ${result.issues_before.length} to ${result.issues_after.length}. Changes marked “Review” were automatic choices; confirm them in the repaired document.`:`No automatic repairs apply to this document. ${result.issues_after.length?'The remaining findings need manual changes.':''}`;
  $('repair-changes').replaceChildren(...result.changes.map(change=>{
    const li=document.createElement('li');
    addText(li,'span','change-criterion',`WCAG ${change.wcag_criterion} · `);
    li.append(change.description);
    if(change.location?.snippet){li.append(' ');addText(li,'span','change-location',`(${change.location.snippet})`);}
    if(change.needs_review)addText(li,'span','review','Review');
    return li;
  }));
  $('download-repaired').textContent=`Download ${result.remediated_file.filename}`;
  const originalFindings = document.createDocumentFragment();
  for (const issue of result.issues_before) {
    const item = addText(originalFindings,'li','',`WCAG ${issue.wcag_criterion} · ${issue.description}`);
    addText(item,'p','location',describeLocation(issue.location).join('\n'));
  }
  $('repair-before').hidden = result.issues_before.length === 0;
  $('repair-before-findings').replaceChildren(originalFindings);
  $('repair').hidden=false;
  announce(`${n} automatic ${n===1?'repair':'repairs'}. ${result.issues_after.length} findings remain.`);
}
$('analyze-form').addEventListener('submit',e=>{e.preventDefault();submitDocument(false);});
$('repair-button').addEventListener('click',()=>submitDocument('preview'));
$('preview-changes').addEventListener('change',()=> {
  $('apply-repairs').disabled = !$('preview-changes').querySelector('input:checked');
});
$('apply-repairs').addEventListener('click',()=>submitDocument('apply'));
$('decline-repairs').addEventListener('click',()=> {
  clearPreview();
  $('repair-button').focus();
  announce('Proposed edits declined. The original is unchanged.');
});
for (const id of ['repair-title','repair-language','wcag-level']) {
  $(id).addEventListener('input', () => {
    if (!state.previewToken) return;
    clearPreview();
    announce('Repair options changed. Preview repairs again.');
  });
}
$('download-repaired').addEventListener('click',()=>{
  if(!state.repair)return;
  const file=state.repair.remediated_file;
  const url=URL.createObjectURL(new Blob([base64ToBytes(file.content_base64)],{type:file.mime_type}));
  const a=document.createElement('a');a.href=url;a.download=file.filename;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);announce('Repaired document downloaded.');
});
$('cancel-button').addEventListener('click',()=>{
  state.requestId++;state.controller?.abort();state.controller=null;setBusy(false);
  notice(new ApiError('The request was canceled.','REQUEST_CANCELED'));$('analyze-button').focus();
});
$('export-button').addEventListener('click',()=>{
  if(!state.report)return;
  const repair=state.repair?{changes:state.repair.changes,issues_before:state.repair.issues_before,remediated_filename:state.repair.remediated_file.filename}:undefined;
  const data={...state.report,...(repair?{repair}:{}),frontend_context:{document_name:state.documentName,wcag_level:state.level,sample:state.sample,scope_note:'Only supported checks were evaluated; this report does not certify full ADA or WCAG compliance.'}};
  const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));
  const a=document.createElement('a');a.href=url;a.download=state.sample?'sample-accessibility-report.json':'accessibility-report.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);announce('JSON report downloaded.');
});
$('csv-button').addEventListener('click',()=>{
  if(!state.report)return;
  // A byte-order mark lets spreadsheet programs read the UTF-8 text correctly.
  const url=URL.createObjectURL(new Blob(['\ufeff'+reportToCsv(state.report.issues)],{type:'text/csv'}));
  const a=document.createElement('a');a.href=url;a.download=state.sample?'sample-accessibility-report.csv':'accessibility-report.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);announce('CSV report downloaded.');
});
async function connect(base,{silent=false}={}){
  state.connectionController?.abort();const controller=new AbortController();state.connectionController=controller;
  $('save-connection').disabled=true;$('connection-error').hidden=true;$('connection-label').textContent='Connecting…';
  try {
    base=normalizeBaseUrl(base);
    const [health,rawFormats]=await Promise.all([
      requestJson(base,'/health',{signal:controller.signal,timeoutMs:8000}),
      requestJson(base,'/formats',{signal:controller.signal,timeoutMs:8000})
    ]);
    if(state.connectionController!==controller)return;
    if(health.status!=='ok')throw new ApiError('The service health check did not return status ok.','INVALID_RESPONSE');
    const formats=parseFormats(rawFormats);state.base=base;state.formats=formats;
    $('connection-dot').classList.add('ready');$('connection-label').textContent='Service connected';
    $('file-input').accept=acceptedTypes(formats);
    const names=formats.supported_mime_types.map(m=>{const ext=acceptedTypes({supported_mime_types:[m]}).split(',').filter(v=>v.startsWith('.'));return ext.length?ext.join(' / '):m;});
    $('formats-hint').textContent=`${names.join(', ')} · Up to ${formats.max_file_size_mb} MB`;
    if(state.file){try{validateFile(state.file,formats);}catch{state.file=null;$('file-input').value='';$('file-summary').hidden=true;}}
    clearReport();refreshButton();$('connection-dialog').close();announce('Analysis service connected. Choose a document to begin.');
  } catch(error){
    if(state.connectionController!==controller)return;
    // Keep an existing connection if switching to another service fails.
    $('connection-label').textContent=state.formats?'Service connected':'Connect service';
    if(!silent)showError($('connection-error'),error);
    refreshButton();
  } finally {if(state.connectionController===controller){state.connectionController=null;$('save-connection').disabled=false;}}
}
$('connect').addEventListener('click',()=>{$('api-url').value=state.base;$('connection-error').hidden=true;$('connection-dialog').showModal();});
function closeConnection(){state.connectionController?.abort();state.connectionController=null;$('save-connection').disabled=false;$('connection-label').textContent=state.formats?'Service connected':'Connect service';$('connection-dialog').close();}
$('close-dialog').addEventListener('click',closeConnection);
$('connection-dialog').addEventListener('cancel',e=>{e.preventDefault();closeConnection();});
$('connection-form').addEventListener('submit',e=>{e.preventDefault();connect($('api-url').value);});
refreshButton();connect(API_BASE_URL,{silent:true});
