'use strict';
const http=require('node:http'), fs=require('node:fs'), path=require('node:path'), crypto=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const HOST=process.env.HOST||'127.0.0.1', PORT=Number(process.env.PORT||4173), dir=__dirname, pub=path.join(dir,'public'), data=process.env.PCEE_DATA_DIR||path.join(dir,'data');
fs.mkdirSync(data,{recursive:true});
const db=new DatabaseSync(path.join(data,'pcee.sqlite'));
db.exec('PRAGMA foreign_keys=ON');
db.exec(
'CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,full_name TEXT NOT NULL,email TEXT NOT NULL UNIQUE COLLATE NOCASE,salt TEXT NOT NULL,password_hash TEXT NOT NULL,created_at TEXT NOT NULL);'+
'CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY,name TEXT NOT NULL,country_code TEXT NOT NULL,currency TEXT NOT NULL,reporting_framework TEXT NOT NULL,ifrs18_policy TEXT NOT NULL,financial_year_start TEXT NOT NULL,created_at TEXT NOT NULL);'+
'CREATE TABLE IF NOT EXISTS memberships(user_id TEXT NOT NULL REFERENCES users(id),workspace_id TEXT NOT NULL REFERENCES workspaces(id),role TEXT NOT NULL,PRIMARY KEY(user_id,workspace_id));'+
'CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL REFERENCES workspaces(id),code TEXT NOT NULL,name TEXT NOT NULL,account_type TEXT NOT NULL,ifrs18_category TEXT,active INTEGER NOT NULL DEFAULT 1,UNIQUE(workspace_id,code));'+
'CREATE TABLE IF NOT EXISTS journal_entries(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL REFERENCES workspaces(id),entry_date TEXT NOT NULL,memo TEXT NOT NULL,status TEXT NOT NULL CHECK(status=\'posted\'),created_by TEXT NOT NULL REFERENCES users(id),created_at TEXT NOT NULL);'+
'CREATE TABLE IF NOT EXISTS journal_lines(id TEXT PRIMARY KEY,journal_entry_id TEXT NOT NULL REFERENCES journal_entries(id),account_id TEXT NOT NULL REFERENCES accounts(id),debit_minor INTEGER NOT NULL CHECK(debit_minor>=0),credit_minor INTEGER NOT NULL CHECK(credit_minor>=0),CHECK((debit_minor>0 AND credit_minor=0) OR (credit_minor>0 AND debit_minor=0)));'+
'CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),expires_at INTEGER NOT NULL);');
const seedAccounts=[
['1000','Cash on hand','asset',null],['1010','Bank account','asset',null],['1100','Accounts receivable','asset',null],['1200','Inventory','asset',null],
['2000','Accounts payable','liability',null],['2100','Tax payable','liability',null],['3000','Owner equity','equity',null],['3100','Retained earnings','equity',null],
['4000','Sales income','income','operating'],['4100','Other operating income','income','operating'],['5000','Cost of sales','expense','operating'],
['6000','Operating expenses','expense','operating'],['6100','Depreciation expense','expense','operating'],['7000','Finance costs','expense','financing'],['8000','Income tax expense','expense','income_tax']];
const id=()=>crypto.randomUUID(), now=()=>new Date().toISOString();
function send(res,code,value,extra){res.writeHead(code,Object.assign({'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'},extra||{}));res.end(JSON.stringify(value));}
function hashPass(pass,salt){return crypto.scryptSync(pass,salt,64).toString('hex');}
function equal(a,b){const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&crypto.timingSafeEqual(x,y);}
function cookies(h){const o={};for(const p of(h||'').split(';')){const i=p.indexOf('=');if(i>0)o[p.slice(0,i).trim()]=decodeURIComponent(p.slice(i+1).trim());}return o;}
function parseAmount(v){const s=String(v??'').trim();if(!/^\d{1,12}(\.\d{1,2})?$/.test(s))return null;const p=s.split('.'),n=Number(p[0])*100+Number((p[1]||'').padEnd(2,'0'));return Number.isSafeInteger(n)?n:null;}
function auth(req){const raw=cookies(req.headers.cookie).pcee_session;if(!raw)return null;const h=crypto.createHash('sha256').update(raw).digest('hex');return db.prepare('SELECT u.id user_id,u.full_name,u.email,w.id workspace_id,w.name workspace_name,w.country_code,w.currency,w.reporting_framework,w.ifrs18_policy,w.financial_year_start FROM sessions s JOIN users u ON u.id=s.user_id JOIN memberships m ON m.user_id=u.id JOIN workspaces w ON w.id=m.workspace_id WHERE s.token_hash=? AND s.expires_at>? ORDER BY w.created_at LIMIT 1').get(h,Date.now())||null;}
function makeCookie(uid){const raw=crypto.randomBytes(32).toString('base64url'),h=crypto.createHash('sha256').update(raw).digest('hex');db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').run(h,uid,Date.now()+1209600000);return'pcee_session='+encodeURIComponent(raw)+'; Path=/; HttpOnly; SameSite=Strict; Max-Age=1209600';}
function body(req){return new Promise((ok,no)=>{let s='';req.on('data',c=>{s+=c;if(s.length>1048576){no(Error('Request is too large.'));req.destroy();}});req.on('end',()=>{try{ok(JSON.parse(s||'{}'));}catch{no(Error('Please send valid form data.'));}});req.on('error',no);});}
function sameOrigin(req){return!req.headers.origin||new URL(req.headers.origin).host===req.headers.host;}
function getAccounts(wid){return db.prepare('SELECT id,code,name,account_type,ifrs18_category FROM accounts WHERE workspace_id=? AND active=1 ORDER BY code').all(wid);}
function seed(wid){const q=db.prepare('INSERT INTO accounts(id,workspace_id,code,name,account_type,ifrs18_category) VALUES(?,?,?,?,?,?)');for(const a of seedAccounts)q.run(id(),wid,...a);}
function trial(wid){return db.prepare('SELECT a.id,a.code,a.name,a.account_type,a.ifrs18_category,COALESCE(SUM(l.debit_minor),0) debit_minor,COALESCE(SUM(l.credit_minor),0) credit_minor FROM accounts a LEFT JOIN journal_lines l ON l.account_id=a.id LEFT JOIN journal_entries e ON e.id=l.journal_entry_id AND e.status=\'posted\' WHERE a.workspace_id=? AND a.active=1 GROUP BY a.id ORDER BY a.code').all(wid);}
const accounting=require('./accounting-engine')(db,{id,now,send,parseAmount});
async function api(req,res,url){
if(req.method!=='GET'&&!sameOrigin(req))return send(res,403,{error:'Request origin was not accepted.'});
if(req.method==='POST'){
let b;try{b=await body(req)}catch(e){return send(res,400,{error:e.message})}
if(url.pathname==='/api/register'){
const full=String(b.fullName||'').trim().slice(0,120),email=String(b.email||'').trim().toLowerCase().slice(0,254),business=String(b.businessName||'').trim().slice(0,160),pass=String(b.password||''),fw=String(b.reportingFramework||'zm_mse'),pol=String(b.ifrs18Policy||'ifrs18_from_2027'),fy=String(b.financialYearStart||'01-01');
if(!full||!business||!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))return send(res,400,{error:'Enter your name, business name, and a valid email.'});
if(pass.length<10)return send(res,400,{error:'Use a password with at least 10 characters.'});
if(!['zm_mse','ifrs_smes_2025','full_ifrs'].includes(fw)||!(fw==='full_ifrs'?['ifrs18_from_2027','ifrs18_early'].includes(pol):pol==='not_applicable'))return send(res,400,{error:'Choose the reporting framework and IFRS 18 application approach.'});
if(!/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(fy))return send(res,400,{error:'Enter the financial year start as MM-DD.'});
const uid=id(),wid=id(),salt=crypto.randomBytes(16).toString('hex');
try{db.exec('BEGIN IMMEDIATE');db.prepare('INSERT INTO users VALUES(?,?,?,?,?,?)').run(uid,full,email,salt,hashPass(pass,salt),now());db.prepare('INSERT INTO workspaces VALUES(?,?,?,?,?,?,?,?)').run(wid,business,'ZM','ZMW',fw,pol,fy,now());db.prepare('INSERT INTO memberships VALUES(?,?,?)').run(uid,wid,'owner');seed(wid);db.exec('COMMIT');return send(res,201,{ok:true},{'Set-Cookie':makeCookie(uid)});}
catch(e){try{db.exec('ROLLBACK')}catch{}if(String(e.message).includes('UNIQUE'))return send(res,409,{error:'An account with that email already exists. Sign in instead.'});console.error(e);return send(res,500,{error:'Business setup could not be completed.'});}}
if(url.pathname==='/api/login'){const email=String(b.email||'').trim().toLowerCase(),pass=String(b.password||''),u=db.prepare('SELECT id,salt,password_hash FROM users WHERE email=?').get(email);if(!u||!equal(hashPass(pass,u.salt),u.password_hash))return send(res,401,{error:'Email or password is incorrect.'});return send(res,200,{ok:true},{'Set-Cookie':makeCookie(u.id)});}
if(url.pathname==='/api/logout'){const raw=cookies(req.headers.cookie).pcee_session;if(raw)db.prepare('DELETE FROM sessions WHERE token_hash=?').run(crypto.createHash('sha256').update(raw).digest('hex'));return send(res,200,{ok:true},{'Set-Cookie':'pcee_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'});}
const a=auth(req);if(!a)return send(res,401,{error:'Please sign in again.'});
if(accounting(req,res,url,a,b))return;
if(url.pathname==='/api/journals'){
const memo=String(b.memo||'').trim().slice(0,240),date=String(b.entryDate||''),lines=Array.isArray(b.lines)?b.lines:[];
if(db.prepare('SELECT 1 FROM period_closures WHERE workspace_id=? AND through_date>=? LIMIT 1').get(a.workspace_id,date))return send(res,400,{error:'This accounting period is closed.'});
if(!memo||! /^\d{4}-\d{2}-\d{2}$/.test(date)||lines.length<2||lines.length>50)return send(res,400,{error:'Add a date, description, and at least two journal lines.'});
const owned=new Set(getAccounts(a.workspace_id).map(x=>x.id)),prepared=[];let dr=0,cr=0;
for(const l of lines){const d=parseAmount(l.debit||'0'),c=parseAmount(l.credit||'0');if(!owned.has(String(l.accountId))||d===null||c===null||(d>0)===(c>0))return send(res,400,{error:'Each line needs one valid account and either a debit or a credit amount.'});prepared.push({accountId:String(l.accountId),debit:d,credit:c});dr+=d;cr+=c;}
if(dr<=0||dr!==cr)return send(res,400,{error:'The journal must balance: total debits must equal total credits.'});
const eid=id();try{db.exec('BEGIN IMMEDIATE');db.prepare('INSERT INTO journal_entries VALUES(?,?,?,?,?,?,?)').run(eid,a.workspace_id,date,memo,'posted',a.user_id,now());const q=db.prepare('INSERT INTO journal_lines VALUES(?,?,?,?,?)');for(const l of prepared)q.run(id(),eid,l.accountId,l.debit,l.credit);db.prepare('INSERT INTO accounting_events VALUES(?,?,?,?,?,?,?)').run(id(),a.workspace_id,a.user_id,'journal.posted',eid,memo,now());db.exec('COMMIT');return send(res,201,{ok:true,id:eid});}catch(e){try{db.exec('ROLLBACK')}catch{}console.error(e);return send(res,500,{error:'The journal could not be posted.'});}}
return send(res,404,{error:'Not found.'});}
if(url.pathname==='/api/session'){const a=auth(req);return a?send(res,200,{authenticated:true,user:{fullName:a.full_name,email:a.email},workspace:{id:a.workspace_id,name:a.workspace_name,countryCode:a.country_code,currency:a.currency,reportingFramework:a.reporting_framework,ifrs18Policy:a.ifrs18_policy,financialYearStart:a.financial_year_start}}):send(res,200,{authenticated:false});}
const a=auth(req);if(url.pathname.startsWith('/api/')&&!a)return send(res,401,{error:'Please sign in again.'});
if(req.method==='GET'&&a&&accounting(req,res,url,a,{}))return;
if(url.pathname==='/api/accounts')return send(res,200,{accounts:getAccounts(a.workspace_id)});
if(url.pathname==='/api/trial-balance')return send(res,200,{rows:trial(a.workspace_id)});
if(url.pathname==='/api/journals'){const es=db.prepare('SELECT id,entry_date,memo,created_at FROM journal_entries WHERE workspace_id=? ORDER BY entry_date DESC,created_at DESC LIMIT 200').all(a.workspace_id),q=db.prepare('SELECT l.debit_minor,l.credit_minor,x.code,x.name FROM journal_lines l JOIN accounts x ON x.id=l.account_id WHERE l.journal_entry_id=? ORDER BY x.code');return send(res,200,{entries:es.map(e=>Object.assign({},e,{lines:q.all(e.id)}))});}
return send(res,404,{error:'Not found.'});}
const server=http.createServer(async(req,res)=>{
res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('X-Frame-Options','DENY');res.setHeader('Referrer-Policy','same-origin');res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
const url=new URL(req.url,'http://'+(req.headers.host||HOST));if(url.pathname.startsWith('/api/')){try{await api(req,res,url)}catch(e){console.error(e);if(!res.headersSent)send(res,500,{error:'Something went wrong.'})}return;}
const request=url.pathname==='/'?'/index.html':url.pathname,file=path.resolve(pub,'.'+request);if(!file.startsWith(pub+path.sep))return send(res,403,{error:'Forbidden.'});
fs.readFile(file,(err,data)=>{if(err)return send(res,404,{error:'Page not found.'});const type=file.endsWith('.html')?'text/html; charset=utf-8':file.endsWith('.css')?'text/css; charset=utf-8':file.endsWith('.js')?'text/javascript; charset=utf-8':'application/octet-stream';res.writeHead(200,{'Content-Type':type,'Cache-Control':'no-store'});res.end(data);});});
server.listen(PORT,HOST,()=>console.log('PCee Books is available at http://'+HOST+':'+PORT));

