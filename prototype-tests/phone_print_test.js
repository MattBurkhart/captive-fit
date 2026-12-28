// Printing where the browser will not print to the paper's edge. Measured from an iPhone's own PDF (Safari, iOS 26.4.2,
// 14 November 2026): letter paper, but a page area of about 532 by 652 points, squatter than a letter sheet, so each
// sheet's last strip fell onto a page of its own. That browser is imitated here by removing the page's @page rule and
// printing to a page of that area; Chromium scales the sheets to the page's width as Safari did.
const { chromium } = require(process.env.PLAYWRIGHT||'playwright-core');
const fs=require('fs'),path=require('path'),os=require('os');
// The page comes from PAGE_URL (fetched once) or from PAGE_FILE.
(async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'phoneprint-'));
 let FILE=process.env.PAGE_FILE||'public/readiness.html',html;
 if(process.env.PAGE_URL){html=await (await fetch(process.env.PAGE_URL)).text();FILE=path.join(dir,'page.html');fs.writeFileSync(FILE,html);}
 else html=fs.readFileSync(FILE,'utf8');
 const stripped=path.join(dir,'no_page_rule.html');fs.writeFileSync(stripped,html.replace(/@page\{size:letter;margin:0\}/g,''));
 const b=await chromium.launch();let fails=0;const errs=[];
 function check(name,ok,detail){if(!ok)fails++;console.log((ok?'  ok   ':'  FAIL ')+name+(detail?'  →  '+detail:''));}
 check('the page carries its @page rule once',(html.match(/@page\{size:letter;margin:0\}/g)||[]).length===1);
 async function print(file,vp,opts,touch,sets){
  const c=await b.newContext({viewport:vp,hasTouch:!!touch,isMobile:!!touch,deviceScaleFactor:touch?3:1});const p=await c.newPage();p.on('pageerror',e=>errs.push(String(e)));
  await p.goto('file://'+file);await p.waitForTimeout(2600);
  const set=(id,v)=>p.$eval('#'+id,(el,v)=>{el.value=v;el.dispatchEvent(new Event('input',{bubbles:true}));},v);
  await p.$eval('#in-company',el=>{el.value='Lone Star Fuel and Market of the Carolinas';el.dispatchEvent(new Event('input',{bubbles:true}));});
  await p.$eval('#in-home',el=>{el.value='GA';el.dispatchEvent(new Event('change',{bubbles:true}));});
  const s=sets||[20,16,9,20,20,20];
  await set('in-prem',s[0]);await set('in-cap',s[1]);await set('in-up',s[2]);await set('in-paid-GL',s[3]);await set('in-paid-WC',s[4]);await set('in-paid-Property',s[5]);await p.waitForTimeout(900);
  await p.evaluate(()=>document.getElementById('pdf-btn').click());await p.waitForTimeout(600);
  const out=path.join(dir,'o'+Math.random().toString(36).slice(2)+'.pdf');await p.pdf(Object.assign({path:out,printBackground:true},opts));
  // The count of pages, read from the PDF itself with no outside tool. Two sheets each end their page, so anything spilled adds a page.
  const raw=fs.readFileSync(out).toString('latin1');const n=(raw.match(/\/Type\s*\/Page(?![s\w])/g)||[]).length;
  const box=(raw.match(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/)||['','?','?']);
  await c.close();
  return {n,out,size:Math.round(+box[1])+' x '+Math.round(+box[2])};
 }
 const good=r=>r.n===2;
 const show=r=>r.n+' pages ('+r.size+' pt)';
 const iphone={width:'7.389in',height:'9.056in',margin:{top:'0',bottom:'0',left:'0',right:'0'}};   // 532 x 652 pt
 console.log('A BROWSER THAT PRINTS TO THE EDGE (desktop, and the server that makes the emailed PDF)');
 let r=await print(FILE,{width:1440,height:1000},{preferCSSPageSize:true},false);check('letter, two pages',good(r)&&r.size==='612 x 792',show(r));
 const desktopOut=r.out;
 console.log('THE IPHONE’S PAGE AREA');
 r=await print(stripped,{width:390,height:844},iphone,true);check('a phone: two pages, nothing spilled',good(r),show(r));
 r=await print(stripped,{width:390,height:844},iphone,true,[5,3,0,14,14,15]);check('a phone, a small owner: two pages',good(r),show(r));
 r=await print(stripped,{width:1440,height:1000},iphone,false);check('the same page area without a touch screen: two pages',good(r),show(r));
 console.log('OTHER PAGE AREAS A BROWSER MIGHT OFFER');
 const m=x=>({top:x,bottom:x,left:x,right:x});
 for(const [label,opts,touch] of [
  ['letter with 0.5 in margins and a 0.6 in band for the browser’s own footer',{format:'Letter',margin:{top:'0.5in',left:'0.5in',right:'0.5in',bottom:'1.1in'}},true],
  ['letter with 0.25 in margins',{format:'Letter',margin:m('0.25in')},true],
  ['A4 with 0.55 in margins and a footer band',{format:'A4',margin:{top:'0.55in',left:'0.55in',right:'0.55in',bottom:'1.4in'}},true],
  ['letter, sideways',{format:'Letter',landscape:true,margin:m('0.4in')},false]]){
   r=await print(stripped,{width:390,height:844},opts,touch);check(label+': two pages',good(r),show(r));}
 check('script errors',errs.length===0,JSON.stringify(errs).slice(0,200));
 if(process.env.KEEP)fs.copyFileSync(desktopOut,process.env.KEEP);
 console.log(fails?('\n'+fails+' CHECK(S) FAILED'):'\nall checks passed','| script errors',JSON.stringify(errs).slice(0,200));await b.close();})();
