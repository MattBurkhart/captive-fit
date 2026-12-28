// Does the PDF follow every input, including the years chosen on the five-year card?
const { chromium } = require(process.env.PLAYWRIGHT||'playwright-core');
(async()=>{const b=await chromium.launch();const errs=[];let fails=0;
 const c=await b.newContext({viewport:{width:1440,height:1000}});const p=await c.newPage();p.on('pageerror',e=>errs.push(String(e)));
 const set=(id,v)=>p.$eval('#'+id,(el,v)=>{el.value=v;el.dispatchEvent(new Event('input',{bubbles:true}));},v);
 const pdf=()=>p.evaluate(()=>{const s=document.querySelectorAll('.sheet');const figs=[...s[0].querySelectorAll('.pd-figs > div')].map(d=>d.querySelector('span').textContent+'='+d.querySelector('b').textContent);
   return {figs:figs.join('; '),small:s[0].querySelector('.pd-small').textContent,say:s[0].querySelector('.pd-say').textContent,checks:[...s[0].querySelectorAll('.pd-checks li')].map(l=>l.textContent).join(' | '),
     legs:[...s[0].querySelectorAll('.pd-leg')].map(u=>u.textContent.replace(/\s+/g,' ')).join(' || '),big:s[0].querySelector('.pd-big').textContent,meta:s[0].querySelector('.pd-meta').textContent,
     bad:s[1].querySelector('.pd-two').textContent.replace(/\s+/g,' '),call:(s[1].querySelector('.pd-call')||{textContent:''}).textContent,chart:s[1].querySelector('.pd-chart').getAttribute('aria-label'),
     kinds:[...s[1].querySelectorAll('.pd-chart text.kind')].map(t=>t.textContent).join(','),cap5:[...s[1].querySelectorAll('.pd-small')][0].textContent,layers:s[1].querySelector('.pd-layers').textContent.replace(/\s+/g,' ')};});
 const pageFive=async()=>{await p.evaluate(()=>document.querySelector('[data-page="five"]').click());await p.waitForTimeout(500);return p.evaluate(()=>document.querySelector('#flip svg').getAttribute('aria-label'));};
 const nums=s=>(s.match(/\$[\d.]+[Mk]/g)||[]).join(' ');
 function check(name,ok,detail){if(!ok)fails++;console.log((ok?'  ok   ':'  FAIL ')+name+(detail?'  →  '+detail:''));}
 await p.goto((process.env.PAGE_URL||'http://localhost:5173/readiness.html'));await p.waitForTimeout(3300);
 await set('in-prem',10);await set('in-cap',11);await set('in-up',4);await set('in-paid-GL',9);await set('in-paid-WC',8);await set('in-paid-Property',10);await p.selectOption('#in-home','TX');await p.waitForTimeout(1200);
 let a=await pdf(),z;
 console.log('EVERY INPUT');
 await set('in-prem',12);await p.waitForTimeout(600);z=await pdf();check('premium',/charges you now=\$1\.5M/.test(z.figs)&&z.big!==a.big&&z.legs!==a.legs&&z.chart!==a.chart,z.figs.split(';')[0]+' | '+z.big.slice(0,48));a=z;
 await set('in-cap',13);await p.waitForTimeout(600);z=await pdf();check('capital',z.figs!==a.figs&&z.chart!==a.chart&&z.cap5!==a.cap5&&z.checks!==a.checks,z.figs.split(';')[1].trim()+' | '+z.cap5.slice(0,60));a=z;
 await set('in-up',6);await p.waitForTimeout(600);z=await pdf();check('other insurance spending',z.figs!==a.figs&&z.legs!==a.legs&&z.checks!==a.checks,z.figs.split(';')[2].trim()+' | '+z.legs.split('||')[1].slice(-60));a=z;
 for(const [l,id] of [['general liability','in-paid-GL'],['workers’ compensation','in-paid-WC'],['property','in-paid-Property']]){await set(id,12);await p.waitForTimeout(600);z=await pdf();check('claims, '+l,z.figs!==a.figs&&z.small!==a.small&&z.big!==a.big&&z.bad!==a.bad,z.small.slice(0,44)+' | '+z.big.slice(0,40));a=z;}
 await p.selectOption('#in-home','GA');await p.waitForTimeout(600);z=await pdf();check('home state',/Georgia/.test(z.meta)&&/Georgia/.test(z.small),z.meta);a=z;
 console.log('THE FIVE YEARS');
 let pf=await pageFive();z=await pdf();check('default (year three bad): the PDF chart ends where the page chart ends',nums(pf)===nums(z.chart),'page: '+nums(pf)+' | pdf: '+nums(z.chart)+' | marked: '+z.kinds);
 // year 1 → bad, year 5 → bad (typical → bad is one press), year 2 → bad and back to typical (two presses)
 await p.click('[data-seq="0"]');await p.waitForTimeout(500);await p.click('[data-seq="4"]');await p.waitForTimeout(500);await p.click('[data-seq="1"]');await p.waitForTimeout(400);await p.click('[data-seq="1"]');await p.waitForTimeout(600);
 pf=await pageFive();let y=await pdf();
 check('three bad years: chart follows',nums(pf)===nums(y.chart)&&y.chart!==z.chart,'page: '+nums(pf)+' | pdf: '+nums(y.chart));
 check('  the years are marked on the PDF',y.kinds==='bad year,bad year,bad year',y.kinds);
 check('  the caption names them',/three bad years among the five/.test(y.cap5),y.cap5.slice(0,120));
 for(let i=0;i<2;i++){const el=(await p.$$('.sheet'))[i];if(i===1){await p.evaluate(()=>document.getElementById('pdf-btn').click());await p.waitForTimeout(600);const s=(await p.$$('.sheet'))[1];await s.scrollIntoViewIfNeeded();await p.waitForTimeout(300);await s.screenshot({path:'v99_sheet2_threebad.png'});await p.evaluate(()=>document.querySelector('.tab[data-view="readiness"]').click());await p.waitForTimeout(500);}}
 await p.click('#seq-reset');await p.waitForTimeout(600);let r=await pdf();check('Reset puts the PDF chart back',r.chart===z.chart&&r.kinds===z.kinds,r.kinds);
 for(let i=0;i<5;i++){if(i!==2){await p.click('[data-seq="'+i+'"]');await p.waitForTimeout(350);}}
 pf=await pageFive();y=await pdf();check('all five years bad',nums(pf)===nums(y.chart)&&/five bad years/.test(y.cap5),nums(y.chart)+' | '+y.kinds);
 const fit=await p.evaluate(()=>[...document.querySelectorAll('.sheet')].map(s=>{const z=parseFloat(getComputedStyle(s).zoom)||1;const f=s.querySelector('.pd-foot').getBoundingClientRect();const secs=[...s.children].filter(n=>!n.classList.contains('pd-foot'));return Math.round((f.top-secs[secs.length-1].getBoundingClientRect().bottom)/z);}));
 await p.click('#seq-reset');await p.waitForTimeout(500);for(const i of [0,1,3,4]){await p.click('[data-seq="'+i+'"]');await p.waitForTimeout(250);await p.click('[data-seq="'+i+'"]');await p.waitForTimeout(250);}await p.click('[data-seq="2"]');await p.waitForTimeout(400);
 pf=await pageFive();y=await pdf();check('five typical years',nums(pf)===nums(y.chart)&&/over five typical years/.test(y.cap5),nums(y.chart)+' | '+y.cap5.slice(0,90));
 await p.click('#seq-reset');await p.waitForTimeout(500);await p.click('[data-seq="2"]');await p.waitForTimeout(300);await p.click('[data-seq="2"]');await p.waitForTimeout(300);await p.click('[data-seq="2"]').catch(()=>{});await p.waitForTimeout(400);
 console.log('THE COUNSEL SWITCH');
 await p.click('#seq-reset');await p.waitForTimeout(500);const before=JSON.stringify(await pdf());
 await p.evaluate(()=>document.querySelector('[data-counsel="off"]').click());await p.waitForTimeout(900);const after=JSON.stringify(await pdf());
 check('the PDF stays on the counsel view when the page is switched to "Without counsel"',before===after);
 console.log(fails?('\n'+fails+' CHECK(S) FAILED'):'\nall checks passed','| script errors',JSON.stringify(errs));await b.close();})();
