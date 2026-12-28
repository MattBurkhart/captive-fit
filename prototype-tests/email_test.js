// Emailing the PDF: what the page asks the server, what it tells the visitor, and the entry point the server uses.
// The page is served over http by a small stand-in server here, as it will be on the site, with a stand-in /send-pdf.
const { chromium } = require(process.env.PLAYWRIGHT||'playwright-core');
const http=require('http'),fs=require('fs');
const FILE=process.env.PAGE_FILE||'public/readiness.html';
(async()=>{let calls=[],answer={status:200,body:'{"ok":true}'},down=false;
 const srv=http.createServer((req,res)=>{
   if(req.url==='/send-pdf'){if(down){req.socket.destroy();return;}let d='';req.on('data',x=>d+=x);req.on('end',()=>{calls.push({method:req.method,type:req.headers['content-type'],body:d});res.writeHead(answer.status,{'content-type':'application/json'});res.end(answer.body);});return;}
   res.writeHead(200,{'content-type':'text/html; charset=utf-8'});res.end(fs.readFileSync(FILE));});
 await new Promise(r=>srv.listen(0,'127.0.0.1',r));const PAGE='http://127.0.0.1:'+srv.address().port+'/';
 const b=await chromium.launch();const errs=[];let fails=0;
 function check(name,ok,detail){if(!ok)fails++;console.log((ok?'  ok   ':'  FAIL ')+name+(detail?'  →  '+detail:''));}
 const c=await b.newContext({viewport:{width:1440,height:1000},timezoneId:'America/Chicago'});const p=await c.newPage();p.on('pageerror',e=>errs.push(String(e)));
 const set=(id,v)=>p.$eval('#'+id,(el,v)=>{el.value=v;el.dispatchEvent(new Event('input',{bubbles:true}));},v);
 await p.goto(PAGE);await p.waitForTimeout(3300);
 await p.fill('#in-name','Jordan Lee');await p.fill('#in-company','Lone Star Fuel');await p.selectOption('#in-home','TX');
 await set('in-prem',10);await set('in-cap',11);await set('in-up',4);await set('in-paid-GL',9);await set('in-paid-WC',8);await set('in-paid-Property',10);await p.waitForTimeout(1300);
 await p.click('[data-seq="0"]');await p.waitForTimeout(400);
 await p.click('#pdf-btn');await p.waitForTimeout(700);
 const said=()=>p.textContent('#mail-said');
 console.log('THE CONTROL');
 check('the bar names the sending and the reply address',/reports@captivefit\.realtech\.one/.test(await p.textContent('.mail-note'))&&/captivefit@realtech\.one/.test(await p.textContent('.mail-note')),(await p.textContent('.mail-note')).slice(0,120));
 check('the PDF still prints the reply address as its contact',(await p.textContent('[data-meta="contact"]'))==='captivefit@realtech.one');
 await p.fill('#mail-to','not-an-address');await p.click('#mail-send');await p.waitForTimeout(300);
 check('a bad address is caught on the page and nothing is sent',(await said())==='Enter a full email address.'&&calls.length===0,await said());
 console.log('SENDING');
 await p.fill('#mail-to','owner@example.com');await p.click('#mail-send');await p.waitForTimeout(700);
 check('one POST as JSON',calls.length===1&&calls[0].method==='POST'&&/application\/json/.test(calls[0].type||''));
 let body={};try{body=JSON.parse(calls[0].body);}catch(e){}
 const sc=body.scenario||{};
 check('it carries the address, the contact and the whole scenario',body.to==='owner@example.com'&&body.contact==='captivefit@realtech.one'&&sc.prem===1000&&sc.comfort===2500&&sc.upkeep===75&&sc.paid&&sc.paid.GL===60&&sc.paid.WC===50&&sc.paid.Property===75&&sc.home==='TX'&&sc.name==='Jordan Lee'&&sc.company==='Lone Star Fuel'&&Array.isArray(sc.seq)&&sc.seq.join()==='bad,typical,bad,typical,typical',JSON.stringify(body).slice(0,300));
 check('and the name of the visitor’s time zone, and nothing else',Object.keys(body).sort().join()==='contact,scenario,to,zone'&&body.zone==='America/Chicago',Object.keys(body).join()+' | zone '+body.zone);
 check('success is confirmed with the sending address',(await said())==='Sent. Look for it from reports@captivefit.realtech.one.',await said());
 answer={status:429,body:'{"code":"RATE_LIMITED"}'};await p.click('#mail-send');await p.waitForTimeout(700);check('a limit is explained',/Too many sends/.test(await said()),await said());
 answer={status:400,body:'{"code":"INVALID_ADDRESS"}'};await p.click('#mail-send');await p.waitForTimeout(700);check('a refused address is explained',/not accepted/.test(await said()),await said());
 answer={status:500,body:'oops'};await p.click('#mail-send');await p.waitForTimeout(700);check('any other failure points to printing',(await said())==='It could not be sent just now. Print or save it instead.',await said());
 down=true;await p.click('#mail-send');await p.waitForTimeout(900);check('no answer at all points to printing too',(await said())==='It could not be sent from here. Print or save it instead.',await said());down=false;
 answer={status:200,body:'{"ok":true}'};const before=calls.length;await p.fill('#mail-to','owner@example.com');await p.press('#mail-to','Enter');await p.waitForTimeout(700);check('Enter in the box sends too',calls.length===before+1);
 console.log('WHAT THE SERVER USES');
 const snap=await p.evaluate(()=>window.captiveFit.snapshot());
 const q=await c.newPage();q.on('pageerror',e=>errs.push(String(e)));await q.goto(PAGE);await q.waitForTimeout(3300);
 const opened=await q.evaluate(s=>window.captiveFit.open(s,{contact:'captivefit@realtech.one'}),snap);await q.waitForTimeout(1200);
 const text=pg=>pg.evaluate(()=>[...document.querySelectorAll('.sheet')].map(s=>s.textContent).join('|'));
 const same=await text(q),orig=await text(p);let i=0;while(i<same.length&&same[i]===orig[i])i++;
 check('a fresh page given the same scenario makes the same two sheets, word for word',opened===true&&same===orig&&same.length>1500,same===orig?same.length+' characters':'first difference at '+i+': server page “'+same.slice(Math.max(0,i-40),i+50).replace(/\n/g,'/')+'” vs page “'+orig.slice(Math.max(0,i-40),i+50).replace(/\n/g,'/')+'”');
 check('a scenario that is not one is refused',await q.evaluate(()=>window.captiveFit.open({prem:'x'})===false&&window.captiveFit.open(null)===false));
 await q.emulateMedia({media:'print'});const pdf=await q.pdf({preferCSSPageSize:true,printBackground:true});fs.writeFileSync(process.env.PDF_OUT||require('path').join(require('os').tmpdir(),'server_made_'+process.pid+'.pdf'),pdf);
 check('and it prints to a PDF',pdf.length>30000,pdf.length+' bytes');
 console.log('THE DATE FOLLOWS THE BROWSER’S TIME ZONE');
 // the server dates its PDF by giving its browser the visitor's zone. Two zones 25 hours apart never share a date.
 const dated=async zone=>{const cz=await b.newContext({viewport:{width:1440,height:1000},timezoneId:zone});const z=await cz.newPage();z.on('pageerror',e=>errs.push(String(e)));await z.goto(PAGE);await z.waitForTimeout(1500);
   const ok=await z.evaluate(s=>window.captiveFit.open(s,{contact:'captivefit@realtech.one'}),snap);await z.waitForTimeout(700);
   const out=await z.evaluate(()=>({date:(document.querySelector('.sheet .pd-meta span')||{}).textContent||'',want:new Date().toLocaleDateString('en-US',{year:'numeric',month:'long',day:'numeric'})}));await cz.close();return {ok,date:out.date,want:out.want};};
 const east=await dated('Pacific/Kiritimati'),west=await dated('Pacific/Pago_Pago');
 check('a page in each zone prints that zone’s date',east.ok===true&&west.ok===true&&east.date===east.want&&west.date===west.want&&/^[A-Z][a-z]+ \d{1,2}, \d{4}$/.test(east.date),east.date+' | '+west.date);
 check('and the two dates differ, so the zone decides the date',east.date!==west.date,east.date+' | '+west.date);
 console.log(fails?('\n'+fails+' CHECK(S) FAILED'):'\nall checks passed','| script errors',JSON.stringify(errs));await b.close();srv.close();})();
