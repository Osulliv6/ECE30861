import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { analyze,EngineError,NO_ISSUE_MESSAGE,SUPPORTED_CRITERIA } from '../engine/index.mjs';
import { parseColor,contrastRatio,isLargeText } from '../engine/contrast.mjs';
import { parseReport } from '../frontend/core.js';
const meta={title:'Syllabus',language:'en'};
const run=(elements,opts)=>analyze({metadata:meta,elements},opts);
const criteria=r=>r.issues.map(i=>i.wcag_criterion);
const syllabus=JSON.parse(await readFile(new URL('./fixtures/parsed/syllabus.json',import.meta.url),'utf8'));

test('reports satisfy the frontend report contract, including the no-issue message',()=>{
  const report=analyze(syllabus);
  assert.equal(parseReport(report),report);
  assert.deepEqual(criteria(report),['2.4.2','1.3.1','1.4.3','1.1.1','1.1.1','1.3.1','2.4.4','1.3.1']);
  const clean=run([{type:'heading',level:1,text:'Title'},{type:'image',alt:'Bar chart of weekly attendance'}]);
  assert.deepEqual(clean,{issues:[],message:NO_ISSUE_MESSAGE});assert.equal(parseReport(clean),clean);
});
test('alt text: missing, placeholder, file name, redundant and long; decorative images are skipped',()=>{
  const r=run([{type:'image'},{type:'image',alt:'image'},{type:'image',alt:'scan 3.JPG'},{type:'image',alt:'Picture of a circuit'},{type:'image',alt:'x'.repeat(151)},{type:'image',alt:''},{type:'image',decorative:true},{type:'image',alt:'Circuit with two resistors in series'}]);
  assert.deepEqual(r.issues.map(i=>i.severity),['serious','serious','serious','minor','minor']);
  assert.ok(r.issues.every(i=>i.wcag_criterion==='1.1.1'));
});
test('heading structure: skipped levels, non-H1 start, empty headings, fake headings, missing headings',()=>{
  const r=run([{type:'heading',level:2,text:'Intro'},{type:'heading',level:4,text:'Deep'},{type:'heading',level:5,text:''},{type:'heading',level:2,text:'Back up'},{type:'text',text:'Office Hours',bold:true,standalone:true},{type:'text',text:'A normal bold sentence.',bold:true,standalone:true}]);
  assert.deepEqual(r.issues.map(i=>[i.wcag_criterion,i.description]),[
    ['1.3.1','The first heading is level 2 rather than level 1.'],['1.3.1','Heading levels skip from 2 to 4.'],['2.4.6','A heading is empty.'],
    ['1.3.1','Text appears to be a section title but uses visual formatting instead of a semantic heading.']]);
  assert.deepEqual(criteria(run([{type:'text',text:'word '.repeat(400)}])),['1.3.1']);
  assert.throws(()=>run([{type:'heading',level:7,text:'x'}]),EngineError);
});
test('contrast math matches WCAG reference values and large-text thresholds',()=>{
  assert.equal(contrastRatio(parseColor('#000'),parseColor('white')).toFixed(1),'21.0');
  assert.equal(contrastRatio(parseColor('rgb(118,118,118)'),parseColor('#fff')).toFixed(2),'4.54');
  assert.equal(parseColor('not-a-color'),null);
  assert.ok(isLargeText({font_size_pt:18}) && isLargeText({font_size_pt:14,bold:true}) && !isLargeText({font_size_pt:14}));
  const grey={type:'text',text:'Due Friday at noon.',color:'#949494'}; // ~3.03:1 on white
  assert.deepEqual(criteria(run([grey])),['1.4.3']);
  assert.deepEqual(criteria(run([{...grey,font_size_pt:18}])),[]);
  assert.deepEqual(criteria(run([{...grey,color:'#767676'}])),[]);
  assert.equal(run([{...grey,color:'#eeeeee'}]).issues[0].severity,'serious');
  assert.deepEqual(criteria(run([{...grey,color:'teal-ish'}])),[],'unknown colors are not guessed');
});
test('links, tables and metadata',()=>{
  assert.deepEqual(run([{type:'link',text:'',href:'a'},{type:'link',text:'Read more...'},{type:'link',text:'https://x.edu/a'},{type:'link',text:'Lab 3 rubric'}]).issues.map(i=>i.severity),['serious','moderate','minor']);
  assert.deepEqual(criteria(run([{type:'table',rows:4},{type:'table',rows:4,has_header_row:true},{type:'table',rows:4,layout:true},{type:'table',rows:1}])),['1.3.1']);
  assert.deepEqual(criteria(analyze({elements:[]})),['2.4.2','3.1.1']);
  assert.deepEqual(criteria(analyze({metadata:{title:'T',language:'english'},elements:[]})),['3.1.1']);
});
test('form controls without an accessible name produce WCAG 4.1.2 findings',()=>{
  const report = analyze({metadata:meta,elements:[
    {type:'form_control',control_type:'text',labelled:false,text:'text',location:{selector:'#name'}},
    {type:'form_control',control_type:'email',labelled:true,text:'Email',location:{selector:'#email'}},
  ]});
  assert.deepEqual(report.issues.map(i=>[i.wcag_criterion,i.location.selector]),[['4.1.2','#name']]);
  assert.deepEqual(analyze({metadata:meta,elements:[{type:'form_control',labelled:false,text:'text'}]},{wcagLevel:'A'}).issues.map(i=>i.wcag_criterion),['4.1.2']);
});
test('WCAG level A excludes AA-only criteria',()=>{
  const levels=new Set(analyze(syllabus,{wcagLevel:'A'}).issues.map(i=>SUPPORTED_CRITERIA[i.wcag_criterion].level));
  assert.deepEqual([...levels],['A']);
  assert.ok(criteria(analyze(syllabus)).includes('1.4.3'));
  assert.throws(()=>analyze(syllabus,{wcagLevel:'AAA'}),e=>e.code==='INVALID_WCAG_LEVEL');
});
test('invalid parser output is rejected; locations stay contract-valid',()=>{
  for(const bad of [null,[],{},{elements:{}},{elements:[{}]},{elements:[{type:'image',location:'p2'}]},{metadata:[],elements:[]}])assert.throws(()=>analyze(bad),e=>e instanceof EngineError && e.code==='INVALID_PARSED_DOCUMENT');
  const r=run([{type:'image',location:{page:0,line:-1,selector:' '}},{type:'link',text:'here',location:{line:12,selector:'#a'}},{type:'link',text:'',location:{}}]);
  assert.deepEqual(r.issues.map(i=>i.location),[{snippet:'Image'},{snippet:'Link'},{line:12,selector:'#a',snippet:'here'}]);
  assert.equal(parseReport(r),r);
});
test('checks the parser could not observe are skipped instead of reported as missing',()=>{
  const pdf={metadata:{title:'T',language:'en',not_extracted:['alt_text','headings','tables']},elements:[{type:'image',alt:null},{type:'heading',level:3,text:'Late'},{type:'text',text:'Big title',font_size_pt:20},{type:'table',rows:4},{type:'link',text:'here'}]};
  assert.deepEqual(criteria(analyze(pdf)),['2.4.4']);
  assert.deepEqual(analyze({metadata:{not_extracted:['title','language']},elements:[]}).issues,[]);
  assert.deepEqual(criteria(analyze({metadata:{not_extracted:[]},elements:[]})),['2.4.2','3.1.1']);
  for(const bad of ['alt_text',[1],{}])assert.throws(()=>analyze({metadata:{not_extracted:bad},elements:[]}),EngineError);
});
test('untagged PDFs get one serious 1.3.1 finding; tagged or non-PDF documents do not',()=>{
  const untagged=analyze({metadata:{...meta,tagged:false,not_extracted:['alt_text','headings','tables']},elements:[{type:'image'}]});
  assert.deepEqual(untagged.issues.map(i=>[i.wcag_criterion,i.severity,i.location]),[['1.3.1','serious',null]]);
  assert.equal(parseReport(untagged),untagged);
  assert.deepEqual(analyze({metadata:{...meta,tagged:true},elements:[]}).issues,[]);
  assert.deepEqual(run([]).issues,[]);
  assert.deepEqual(criteria(analyze({metadata:{...meta,tagged:false},elements:[]},{wcagLevel:'A'})),['1.3.1']);
  assert.throws(()=>analyze({metadata:{...meta,tagged:'no'},elements:[]}),EngineError);
});
test('contrast is skipped when the parser could not determine the colors',()=>{
  assert.deepEqual(run([{type:'text',text:'On an image',contrast_unknown:true}]).issues,[]);
  assert.deepEqual(criteria(run([{type:'link',text:'Syllabus',href:'/s',color:'#bbbbbb'}])),['1.4.3']);
});

test('uncertain PDF headings keep verified findings and avoid gaps across unavailable pages', () => {
  const report = analyze({
    metadata:{format:'pdf',title:'Outline',language:'en',tagged:true,unknown_heading_pages:[2]},
    elements:[
      {type:'heading',level:1,text:'Start',location:{page:1}},
      {type:'heading',level:3,text:'Recovered',location:{page:3}},
      {type:'heading',level:5,text:'Verified gap',location:{page:3}},
    ],
  });
  assert.deepEqual(report.issues.map(issue => issue.location.snippet), ['Verified gap']);
  assert.equal(report.review_notes[0].page, 2);
});
test('frames, video captions, focus order, language of parts, and duplicate IDs produce their own findings',()=>{
  const report=run([
    {type:'frame',labelled:false,text:'https://video.example/embed/1',location:{line:3}},
    {type:'frame',labelled:true,text:'Lecture 3 video',location:{line:4}},
    {type:'media',media_type:'video',has_captions:false,text:'lecture.mp4',location:{line:5}},
    {type:'media',media_type:'video',has_captions:true,text:'captioned.mp4',location:{line:6}},
    {type:'focus_order',tabindex:2,text:'Submit',location:{line:7}},
    {type:'language_part',language:'french',text:'Bonjour',location:{line:8}},
    {type:'language_part',language:'fr-CA',text:'Salut',location:{line:9}},
    {type:'language_part',language:'',text:'Unknown',location:{line:10}},
    {type:'duplicate_id',id:'name',count:2,location:{line:11,selector:'#name'}},
  ]);
  assert.equal(parseReport(report),report);
  assert.deepEqual(report.issues.map(i=>[i.wcag_criterion,i.severity,i.location.line]),[
    ['4.1.2','moderate',3],['1.2.2','serious',5],['2.4.3','moderate',7],['3.1.2','moderate',8],['4.1.1','minor',11]]);
  assert.match(report.issues[2].description,/tabindex="2"/);
  assert.match(report.issues[4].description,/used by 2 elements/);
  // Language of parts is level AA; the other new criteria are level A.
  assert.deepEqual(criteria(analyze({metadata:meta,elements:[{type:'language_part',language:'french',text:'Bonjour'},{type:'focus_order',tabindex:1,text:'x'}]},{wcagLevel:'A'})),['2.4.3']);
  assert.deepEqual(['1.2.2','2.4.3','3.1.2','4.1.1'].map(c=>SUPPORTED_CRITERIA[c].level),['A','A','AA','A']);
});
test('an invalid page language is named, and a missing one keeps the original message',()=>{
  assert.deepEqual(analyze({metadata:{title:'T',language:'english'},elements:[]}).issues.map(i=>i.description),
    ['The document’s primary language “english” is not a valid language tag.']);
  assert.deepEqual(analyze({metadata:{title:'T'},elements:[]}).issues.map(i=>i.description),
    ['The document’s primary language is not specified.']);
});
