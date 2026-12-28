// What your state changes: every state, the tax arithmetic, the state-fund rule, the panel and the PDF line;
// one rate on both tabs; and claims on workers' compensation alone in a state-fund state
const { chromium } = require(process.env.PLAYWRIGHT||'playwright-core');
const PAGE=process.env.PAGE_URL||'http://localhost:5173/readiness.html';
(async()=>{const b=await chromium.launch();const errs=[];let fails=0;
 function check(name,ok,detail){if(!ok)fails++;console.log((ok?'  ok   ':'  FAIL ')+name+(detail?'  →  '+detail:''));}
 const c=await b.newContext({viewport:{width:1440,height:1000}});const p=await c.newPage();p.on('pageerror',e=>errs.push(String(e)));
 const set=(id,v)=>p.$eval('#'+id,(el,v)=>{el.value=v;el.dispatchEvent(new Event('input',{bubbles:true}));},v);
 const home=async code=>{await p.selectOption('#in-home',code);await p.waitForTimeout(160);};
 const snap=()=>p.evaluate(()=>{const t=id=>(document.getElementById(id)||{textContent:''}).textContent.replace(/\s+/g,' ').trim();const card=document.getElementById('statecard');
   return {shown:!card.hidden,title:t('st-h'),rows:[...document.querySelectorAll('#st-rows .strow')].map(r=>r.textContent.replace(/\s+/g,' ').trim()),nums:[...document.querySelectorAll('#st-rows .st-num')].map(n=>n.textContent),
     answer:t('answer'),checks:[...document.querySelectorAll('.check, .ck')].map(n=>n.textContent.replace(/\s+/g,' ').trim().slice(0,60)).join(' | '),facts:[...document.querySelectorAll('#facts li, .facts li, #dollarfacts li')].map(n=>n.textContent).join(' ')||(document.body.innerText.match(/Running costs, item by item.*?collateral\./)||[''])[0],
     total:t('in-total'),wcDisabled:document.getElementById('in-paid-WC').disabled,wcLabel:t('l-paid-WC'),wcVal:t('v-paid-WC'),premLabel:t('l-prem'),
     pdfLine:(document.querySelector('.sheet .pd-small')||{textContent:''}).textContent,pdfFigs:[...document.querySelectorAll('.sheet .pd-figs > div')].map(d=>d.textContent.replace(/\s+/g,' ')).join(' ; ')};});
 await p.goto(PAGE);await p.waitForTimeout(3300);
 const data=await p.evaluate(()=>({codes:[...document.querySelectorAll('#in-home option')].map(o=>o.value).filter(Boolean)}));
 console.log('BEFORE A STATE IS CHOSEN');
 await set('in-prem',10);await set('in-cap',11);await set('in-up',4);await set('in-paid-GL',9);await set('in-paid-WC',8);await set('in-paid-Property',10);await p.waitForTimeout(1300);
 const none=await snap();check('the panel is hidden',!none.shown);check('running costs use the flat 3.5%',/\$35k premium tax and assessments at 3\.5%/.test(none.facts),none.facts.slice(0,150));
 console.log('THE CARD OPENS ON ONE LINE');
 await home('TX');
 let one=await p.evaluate(()=>({sum:document.getElementById('st-sum').textContent,detailHidden:document.getElementById('st-detail').hidden,btn:document.getElementById('st-more').textContent,exp:document.getElementById('st-more').getAttribute('aria-expanded')}));
 check('closed at first, with its summary',one.detailHidden&&one.btn==='See more'&&one.exp==='false'&&one.sum==='Premium tax and assessments pass through at 3.6%, about $36k a year.',one.sum);
 await p.click('#st-more');await p.waitForTimeout(200);
 one=await p.evaluate(()=>({detailHidden:document.getElementById('st-detail').hidden,btn:document.getElementById('st-more').textContent,exp:document.getElementById('st-more').getAttribute('aria-expanded')}));
 check('See more opens the four rows',!one.detailHidden&&one.btn==='See less'&&one.exp==='true');
 await home('OH');one=await p.evaluate(()=>({sum:document.getElementById('st-sum').textContent,detailHidden:document.getElementById('st-detail').hidden}));
 check('it stays open when the state changes, and the summary names the state fund',!one.detailHidden&&/pass through at 3\.4%, about \$34k a year\. Workers’ compensation stays out of the captive: Ohio runs it through a state fund\./.test(one.sum),one.sum);
 await home('OR');one=await p.evaluate(()=>document.getElementById('st-sum').textContent);check('Oregon’s summary says flat',/pass through at a flat 3\.5%/.test(one),one);
 console.log('CONNECTICUT, THE ANCHOR');
 await home('CT');const ct=await snap();
 check('Connecticut comes to exactly today’s figures',ct.answer===none.answer&&ct.checks===none.checks&&/\$35k premium tax and assessments at 3\.5%/.test(ct.facts),ct.nums[0]);
 check('its row reads 1.5% plus the allowance',/taxes an insurer’s premiums at 1\.5%\. With a 2% allowance[^.]*, 3\.5% of your premium passes through: about \$35k a year\./.test(ct.rows[0]),ct.rows[0].slice(0,200));
 console.log('EVERY STATE');
 let bad=[],rates={},seen=0;
 for(const code of data.codes){await home(code);const s=await snap();seen++;
   const rate=parseFloat(s.nums[0]);rates[code]=rate;
   if(!s.shown||s.rows.length!==4||!(rate>=2.4&&rate<=7)||/NaN|undefined|null/.test(s.rows.join(' ')+s.answer+s.facts+s.pdfLine)||!s.title.startsWith('What ')||!/pass through at /.test(s.pdfLine))bad.push(code+':'+s.nums[0]);}
 check(seen+' states each show four rows, a rate between 2.4% and 7%, and nothing broken',bad.length===0,bad.join(' ')||('lowest '+Object.entries(rates).sort((a,b)=>a[1]-b[1])[0].join(' ')+'%, highest '+Object.entries(rates).sort((a,b)=>b[1]-a[1])[0].join(' ')+'%'));
 check('no state shows zero',Object.values(rates).every(r=>r>0));
 check('script errors',errs.length===0,JSON.stringify(errs).slice(0,200));
 console.log('PARTICULAR STATES');
 await home('TX');let s=await snap();check('Texas: 1.6% + 2% = 3.6%, about $36k',s.nums[0]==='3.6%'&&/about \$36k a year/.test(s.rows[0])&&/\$36k premium tax and assessments at 3\.6%/.test(s.facts)&&/Tex\. Ins\. Code § 221\.002 \(statute\)/.test(s.rows[0]),s.rows[0].slice(0,230));
 const tx=s;
 await home('GA');s=await snap();check('Georgia: 2.25% + 2.5% local + 2% = 6.75%, about $67.5k',s.nums[0]==='6.75%'&&/adds a 2\.5% local premium tax/.test(s.rows[0])&&/about \$67\.5k a year/.test(s.rows[0]),s.rows[0].slice(0,200));
 await home('KY');s=await snap();check('Kentucky: 2% + 1.8% surcharge + 2% = 5.8%',s.nums[0]==='5.8%'&&/adds a 1\.8% surcharge/.test(s.rows[0]));
 await home('WV');s=await snap();check('West Virginia: 2% + 1% + 2% = 5%',s.nums[0]==='5%'&&/adds a 1% additional premium tax/.test(s.rows[0]));
 await home('IL');s=await snap();check('Illinois: 0.5% + 2% = 2.5%, with the note on retaliatory taxes',s.nums[0]==='2.5%'&&/A fronting carrier from another state may pay more/.test(s.rows[0]),s.rows[0].slice(-150));
 await home('OR');s=await snap();check('Oregon keeps the flat 3.5% and says why',s.nums[0]==='3.5%'&&/has no premium tax of its own; its section is repealed/.test(s.rows[0])&&/\$35k premium tax and assessments at 3\.5%/.test(s.facts)&&/a flat allowance/.test(s.pdfLine),s.rows[0].slice(0,200));
 await home('AR');s=await snap();check('Arkansas keeps the flat 3.5% and says it is not read',s.nums[0]==='3.5%'&&/has not been read in an official source yet/.test(s.rows[0]),s.rows[0].slice(0,160));
 await home('NC');s=await snap();check('North Carolina carries its note on the three lines',/Workers’ compensation is taxed at 2\.5% here, and property carries an extra 0\.74%/.test(s.rows[0]));
 console.log('THE STATE-FUND STATES');
 for(const code of ['ND','OH','WA']){await home(code);s=await snap();
   check(code+': the line is out, its slider off, its claims left out',s.nums[1]==='Out'&&s.wcDisabled&&s.wcVal==='not in the captive'&&/through .*’s state fund/.test(s.wcLabel)&&s.total==='About $135k paid out a year'&&/general liability and property/.test(s.premLabel)&&/Workers’ compensation ?State fund ?not in the captive/.test(s.pdfFigs)&&/general liability and property/.test(s.pdfFigs),s.total+' | '+s.wcLabel);}
 await home('WY');s=await snap();check('Wyoming is flagged and left in',s.nums[1]==='Check'&&!s.wcDisabled&&s.total==='About $185k paid out a year'&&/not yet confirmed, so this page leaves it in/.test(s.rows[1]));
 await home('TX');s=await snap();check('back to Texas: the line returns with its figure',s.nums[1]==='In'&&!s.wcDisabled&&s.wcVal==='$50k'&&s.total==='About $185k paid out a year'&&/all three lines/.test(s.premLabel));
 console.log('THE OTHER TWO ROWS');
 check('Texas, one of the twelve: licensing row compares with Vermont',/Texas licenses captives: minimum capital at least \$250,000, and about \$[\d,]+ a year in state premium tax and license fee, beside Vermont’s \$250,000 and about \$[\d,]+\. Those are the states’ own charges, not what a captive spends there\./.test(s.rows[2]),s.rows[2].slice(0,200));
 check('buying directly: Texas’s tax, and a question for counsel',/Texas’s tax on insurance bought directly from a captive licensed elsewhere: 4\.85%.*one for counsel/.test(s.rows[3]),s.rows[3].slice(0,170));
 await home('CA');s=await snap();check('California does not license captives',s.nums[2]==='No'&&/does not license captives, so yours would be licensed in another state/.test(s.rows[2]));
 await home('KS');s=await snap();check('Kansas: no direct-placement tax found is not called none',/No tax on insurance bought directly[^.]*was found in Kansas, which is not the same as none/.test(s.rows[3]),s.rows[3].slice(0,150));
 console.log('ONE RATE ON BOTH TABS');
 const cap=()=>p.evaluate(()=>{const t=id=>document.getElementById(id).textContent.replace(/\s+/g,' ').trim();return {grid:t('domgrid'),note:t('dom-note'),sum:t('st-sum').replace(/ Workers’ compensation stays out.*$/,'')};});
 await home('CA');s=await snap();let cp=await cap();
 check('California: the Capital tab shows the rate the page uses, in the same words',/Premium tax and assessments pass through at 4\.35%, about \$43\.5k a year\. “What California changes”, on the Readiness tab, has the detail\./.test(cp.grid)&&cp.grid.includes(cp.sum),cp.grid.slice(-170));
 check('the tax on buying directly is in the state card and not on the Capital tab',!/bought directly|does not arise/.test(cp.grid+cp.note)&&/California’s tax on insurance bought directly from a captive licensed elsewhere: 3%\. This page avoids/.test(s.rows[3]),s.rows[3].slice(0,150));
 await home('TN');s=await snap();cp=await cap();check('Tennessee: the note on exemption went with it',/A captive licensed at home is exempt\. This page avoids/.test(s.rows[3])&&!/exempt/.test(cp.grid),s.rows[3].slice(0,190));
 {const off=[];for(const code of data.codes){await home(code);cp=await cap();if(!cp.grid.includes(cp.sum)||/bought directly/.test(cp.grid))off.push(code);}
  check(data.codes.length+' states: the Capital tab repeats the Readiness tab’s sentence, and no other rate',off.length===0,off.join(' '));}
 console.log('CLAIMS ON WORKERS’ COMPENSATION ALONE');
 const look=()=>p.evaluate(()=>({blank:document.getElementById('app').classList.contains('blank'),sheets:document.querySelectorAll('.sheet').length,answer:document.getElementById('answer').textContent.replace(/\s+/g,' ').trim(),total:document.getElementById('in-total').textContent.trim()}));
 const wcAlone=code=>({name:'',company:'',home:code,prem:1000,comfort:2500,upkeep:75,paid:{GL:0,WC:50,Property:0},seq:['typical','typical','bad','typical','typical']});
 await home('TX');await set('in-paid-GL',0);await set('in-paid-Property',0);await p.waitForTimeout(500);let w=await look();
 check('Texas answers from workers’ compensation alone',!w.blank&&w.sheets===2&&w.total==='About $50k paid out a year',w.total+' | '+w.answer.slice(0,60));
 for(const code of ['ND','OH','WA']){await home(code);await p.waitForTimeout(300);w=await look();const told=await p.evaluate(sc=>window.captiveFit.open(sc,{}),wcAlone(code));
   check(code+': no answer, no sheets, and the page says which claims to add',w.blank&&w.sheets===0&&told===false&&/^Add general liability or property claims\. Workers’ compensation runs through .+’s state fund, not the captive/.test(w.answer)&&w.total==='Add claims on another line',w.answer.slice(0,120));}
 {const q=await b.newPage({viewport:{width:390,height:844}});await q.goto(PAGE);await q.waitForTimeout(3300);const qs=(id,v)=>q.$eval('#'+id,(el,v)=>{el.value=v;el.dispatchEvent(new Event('input',{bubbles:true}));},v);
  await q.selectOption('#in-home','TX');await qs('in-prem',10);await qs('in-paid-WC',8);await q.waitForTimeout(600);await q.selectOption('#in-home','OH');await q.waitForTimeout(900);
  check('on a phone the message fits: no sideways overflow',await q.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)===0&&/^Add general liability/.test(await q.evaluate(()=>document.getElementById('answer').textContent.trim())));await q.close();}
 await p.click('#pdf-btn');await p.waitForTimeout(400);w=await look();check('Get the PDF leads back to the figures',!(await p.evaluate(()=>document.getElementById('app').classList.contains('on-pdf')))&&w.sheets===0);
 await home('TX');await p.waitForTimeout(400);w=await look();check('back in Texas the same claims count again',!w.blank&&w.sheets===2&&w.total==='About $50k paid out a year',w.total);
 await set('in-paid-GL',9);await set('in-paid-Property',10);await p.waitForTimeout(500);w=await look();check('with the other two lines back, the figures are as before',w.total==='About $185k paid out a year',w.total);
 await home('KS');
 console.log('BEFORE ANY FIGURES');
 await p.click('#in-clear');await p.waitForTimeout(600);s=await snap();
 check('the panel still shows for the chosen state, without dollars',s.shown&&s.nums[0]==='3.98%'&&!/about \$/.test(s.rows[0]),s.rows[0].slice(0,150));
 await p.selectOption('#in-home','');await p.waitForTimeout(300);s=await snap();check('choosing no state hides the panel',!s.shown);
 console.log('LINKS');
 await home('TX');const links=await p.evaluate(()=>[...document.querySelectorAll('#st-rows a')].map(a=>a.href+' '+a.target+' '+a.rel));check('the source opens the state’s own page in a new tab',links.length===1&&/statutes\.capitol\.texas\.gov.*_blank noopener/.test(links[0]),links[0]);
 console.log('PHONE');
 const c2=await b.newContext({viewport:{width:390,height:844}});const q=await c2.newPage();q.on('pageerror',e=>errs.push(String(e)));
 await q.goto(PAGE);await q.waitForTimeout(3200);await q.selectOption('#in-home','GA');for(const [id,v] of [['in-prem',10],['in-cap',11],['in-paid-GL',9]])await q.$eval('#'+id,(el,v)=>{el.value=v;el.dispatchEvent(new Event('input',{bubbles:true}));},v);await q.waitForTimeout(1200);
 check('no sideways overflow on a phone',await q.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)===0);
 const el=await q.$('#statecard');await el.scrollIntoViewIfNeeded();await q.waitForTimeout(300);await el.screenshot({path:'state_'+Date.now()+'.png'});await c2.close();
 // a picture for review
 for(const [id,v] of [['in-prem',10],['in-cap',11],['in-up',4],['in-paid-GL',9],['in-paid-WC',8],['in-paid-Property',10]])await set(id,v);await p.waitForTimeout(1200);
 await p.evaluate(()=>window.scrollTo(0,0));await p.waitForTimeout(400);await p.screenshot({path:'state_'+Date.now()+'.png'});
 await p.click('#st-more');await p.waitForTimeout(300);await p.screenshot({path:'state_'+Date.now()+'.png'});await p.click('#st-more');await p.waitForTimeout(200);
 await home('OH');await p.waitForTimeout(700);await p.screenshot({path:'state_'+Date.now()+'.png'});
 console.log(fails?('\n'+fails+' CHECK(S) FAILED'):'\nall checks passed','| script errors',JSON.stringify(errs).slice(0,300));await b.close();})();
