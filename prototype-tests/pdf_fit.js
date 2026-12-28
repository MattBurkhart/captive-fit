const { chromium } = require(process.env.PLAYWRIGHT||'playwright-core');
(async()=>{const b=await chromium.launch();const errs=[];
 const c=await b.newContext({viewport:{width:1440,height:1000}});const p=await c.newPage();p.on('pageerror',e=>errs.push(String(e)));
 const set=(id,v)=>p.$eval('#'+id,(el,v)=>{el.value=v;el.dispatchEvent(new Event('input',{bubbles:true}));},v);
 await p.goto((process.env.PAGE_URL||'http://localhost:5173/readiness.html'));await p.waitForTimeout(3300);
 const fit=()=>p.evaluate(()=>[...document.querySelectorAll('.sheet')].map(s=>{const f=s.querySelector('.pd-foot').getBoundingClientRect();const secs=[...s.children].filter(n=>!n.classList.contains('pd-foot'));return Math.round(f.top-secs[secs.length-1].getBoundingClientRect().bottom);}));
 // scenarios: [premium idx, capital idx, other idx, GL, WC, Property, home, counsel]
 const S=[['base \$1M',10,11,4,9,8,10,'TX'],['large \$5M',20,11,4,12,12,12,'DC'],['small \$500k, heavy claims',7,11,0,12,12,13,'NC'],['no capital entered',10,null,0,9,8,10,''],['thin margin',10,11,5,9,9,11,'CT'],['\$1.5M',12,11,4,12,11,10,'HI'],['tiny capital',10,1,4,9,8,10,'WA'],['max everything',24,20,12,20,20,20,'MA']];
 let worst=[999,999];
 for(const s of S){
  await p.evaluate(()=>{const b=document.getElementById('in-clear');if(b&&!b.hidden)b.click();});await p.waitForTimeout(350);
  const max=id=>p.$eval('#'+id,el=>parseInt(el.max));
  const clamp=async(id,v)=>Math.min(v,await max(id));
  await set('in-prem',await clamp('in-prem',s[1]));if(s[2]!==null)await set('in-cap',await clamp('in-cap',s[2]));await set('in-up',await clamp('in-up',s[3]));
  await set('in-paid-GL',await clamp('in-paid-GL',s[4]));await set('in-paid-WC',await clamp('in-paid-WC',s[5]));await set('in-paid-Property',await clamp('in-paid-Property',s[6]));await p.selectOption('#in-home',s[7]);await p.waitForTimeout(700);
  await p.evaluate(()=>document.getElementById('pdf-btn').click());await p.waitForTimeout(500);
  const f=await fit();worst=[Math.min(worst[0],f[0]),Math.min(worst[1],f[1])];
  console.log(s[0].padEnd(28),'spare px:',JSON.stringify(f),'|',await p.evaluate(()=>document.querySelector('.pd-say').textContent.slice(0,64)));
  await p.evaluate(()=>document.querySelector('.tab[data-view="readiness"]').click());await p.waitForTimeout(400);
 }
 console.log('worst spare, page 1 and page 2:',JSON.stringify(worst),'| errors',JSON.stringify(errs));await b.close();})();
