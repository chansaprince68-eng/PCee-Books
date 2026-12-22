'use strict';
// Accounting operations for the hosted preview. All amounts are integer ngwee.
module.exports = function createAccountingEngine(db, {id, now, send, parseAmount}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounting_documents (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      kind TEXT NOT NULL, reference TEXT NOT NULL, party TEXT NOT NULL,
      document_date TEXT NOT NULL, due_date TEXT NOT NULL, amount_minor INTEGER NOT NULL,
      account_id TEXT NOT NULL REFERENCES accounts(id), journal_id TEXT NOT NULL REFERENCES journal_entries(id),
      UNIQUE(workspace_id,kind,reference));
    CREATE TABLE IF NOT EXISTS document_allocations (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      document_id TEXT NOT NULL REFERENCES accounting_documents(id), amount_minor INTEGER NOT NULL,
      payment_date TEXT NOT NULL, journal_id TEXT NOT NULL REFERENCES journal_entries(id));
    CREATE TABLE IF NOT EXISTS accounting_events (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      actor_id TEXT NOT NULL REFERENCES users(id), event_type TEXT NOT NULL,
      entity_id TEXT NOT NULL, detail TEXT NOT NULL, occurred_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS period_closures (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id), through_date TEXT NOT NULL,
      PRIMARY KEY(workspace_id,through_date));
    CREATE TABLE IF NOT EXISTS statement_notes (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id), period_end TEXT NOT NULL,
      note_key TEXT NOT NULL, content TEXT NOT NULL, PRIMARY KEY(workspace_id,period_end,note_key));
    CREATE TABLE IF NOT EXISTS payroll_rule_versions (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      effective_from TEXT NOT NULL, rules_json TEXT NOT NULL, UNIQUE(workspace_id,effective_from));
    CREATE TABLE IF NOT EXISTS payroll_runs (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      pay_date TEXT NOT NULL, employee TEXT NOT NULL, rule_id TEXT NOT NULL REFERENCES payroll_rule_versions(id),
      result_json TEXT NOT NULL, journal_id TEXT NOT NULL REFERENCES journal_entries(id));
    CREATE TABLE IF NOT EXISTS group_snapshots (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      company_name TEXT NOT NULL, period_end TEXT NOT NULL, balances_json TEXT NOT NULL,
      UNIQUE(workspace_id,company_name,period_end));
    CREATE TABLE IF NOT EXISTS group_adjustments (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id),
      period_end TEXT NOT NULL, reason TEXT NOT NULL, lines_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS asset_register (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), name TEXT NOT NULL,
      acquired TEXT NOT NULL, cost INTEGER NOT NULL, residual INTEGER NOT NULL, life_months INTEGER NOT NULL,
      journal_id TEXT NOT NULL REFERENCES journal_entries(id));
    CREATE TABLE IF NOT EXISTS asset_depreciation (
      id TEXT PRIMARY KEY, asset_id TEXT NOT NULL REFERENCES asset_register(id), period_end TEXT NOT NULL,
      amount INTEGER NOT NULL, journal_id TEXT NOT NULL REFERENCES journal_entries(id), UNIQUE(asset_id,period_end));
  `);
  const dateOK = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;
  const fail = message => { throw Error(message); };
  const account = (wid,code) => db.prepare('SELECT id,account_type FROM accounts WHERE workspace_id=? AND code=? AND active=1').get(wid,code);
  const event = (a,type,entity,detail) => db.prepare('INSERT INTO accounting_events VALUES(?,?,?,?,?,?,?)').run(id(),a.workspace_id,a.user_id,type,entity,detail,now());
  function openDate(wid,date) {
    if (!dateOK(date)) fail('Enter a valid accounting date.');
    if (db.prepare('SELECT 1 FROM period_closures WHERE workspace_id=? AND through_date>=? LIMIT 1').get(wid,date)) fail('This accounting period is closed.');
  }
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const result=fn(); db.exec('COMMIT'); return result; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  function journal(a,date,memo,lines) {
    openDate(a.workspace_id,date);
    if (lines.some(l=>!l.account || !Number.isSafeInteger(l.d) || !Number.isSafeInteger(l.c) || l.d<0 || l.c<0 || (l.d>0)===(l.c>0))) fail('Invalid journal line.');
    const d=lines.reduce((s,l)=>s+l.d,0), c=lines.reduce((s,l)=>s+l.c,0);
    if (!Number.isSafeInteger(d)||d<=0||d!==c) fail('Journal debits and credits must balance.');
    const eid=id(); db.prepare('INSERT INTO journal_entries VALUES(?,?,?,?,?,?,?)').run(eid,a.workspace_id,date,memo,'posted',a.user_id,now());
    const insert=db.prepare('INSERT INTO journal_lines VALUES(?,?,?,?,?)');
    lines.forEach(l=>insert.run(id(),eid,l.account.id,l.d,l.c));
    event(a,'journal.posted',eid,memo); return eid;
  }
  function payrollAccount(wid,code,name,type) {
    let a=account(wid,code);
    if (!a) { db.prepare('INSERT INTO accounts(id,workspace_id,code,name,account_type,ifrs18_category) VALUES(?,?,?,?,?,?)').run(id(),wid,code,name,type,type==='expense'?'operating':null); a=account(wid,code); }
    if (a.account_type!==type) fail('Payroll account mapping has an incompatible type.');
    return a;
  }
  function documents(wid) {
    return db.prepare(`SELECT d.*,COALESCE((SELECT SUM(p.amount_minor) FROM document_allocations p WHERE p.document_id=d.id),0) paid_minor
      FROM accounting_documents d WHERE d.workspace_id=? ORDER BY document_date DESC,reference`).all(wid);
  }
  function report(wid,from,to) {
    if (!dateOK(from)||!dateOK(to)||from>to) fail('Choose a valid reporting period.');
    const rows=db.prepare(`SELECT a.code,a.name,a.account_type,a.ifrs18_category,
      COALESCE(SUM(CASE WHEN e.entry_date<=? THEN l.debit_minor ELSE 0 END),0) debit_minor,
      COALESCE(SUM(CASE WHEN e.entry_date<=? THEN l.credit_minor ELSE 0 END),0) credit_minor,
      COALESCE(SUM(CASE WHEN e.entry_date>=? AND e.entry_date<=? THEN l.debit_minor ELSE 0 END),0) period_debit,
      COALESCE(SUM(CASE WHEN e.entry_date>=? AND e.entry_date<=? THEN l.credit_minor ELSE 0 END),0) period_credit
      FROM accounts a LEFT JOIN journal_lines l ON l.account_id=a.id
      LEFT JOIN journal_entries e ON e.id=l.journal_entry_id AND e.status='posted'
      WHERE a.workspace_id=? GROUP BY a.id ORDER BY a.code`).all(to,to,from,to,from,to,wid);
    const notes=db.prepare('SELECT note_key,content FROM statement_notes WHERE workspace_id=? AND period_end=?').all(wid,to);
    const cashRows=db.prepare(`SELECT e.id,e.entry_date,e.memo, SUM(l.debit_minor-l.credit_minor) movement,
      CASE WHEN p.id IS NOT NULL THEN 'operating' ELSE 'unclassified' END category
      FROM journal_entries e JOIN journal_lines l ON l.journal_entry_id=e.id JOIN accounts a ON a.id=l.account_id
      LEFT JOIN document_allocations p ON p.journal_id=e.id
      WHERE e.workspace_id=? AND e.entry_date>=? AND e.entry_date<=? AND a.code IN ('1000','1010')
      GROUP BY e.id ORDER BY e.entry_date`).all(wid,from,to);
    const openingCash=db.prepare(`SELECT COALESCE(SUM(l.debit_minor-l.credit_minor),0) n FROM journal_lines l
      JOIN journal_entries e ON e.id=l.journal_entry_id JOIN accounts a ON a.id=l.account_id
      WHERE e.workspace_id=? AND e.entry_date<? AND a.code IN ('1000','1010')`).get(wid,from).n;
    return {from,to,rows,notes,cashRows,openingCash,limitations:['Draft statements require accounting policy and disclosure review.','Unclassified cash movements require review. Group adjustments are not included.']};
  }
  return function handle(req,res,url,a,b) {
    const p=url.pathname;
    if (!p.startsWith('/api/accounting/')) return false;
    try {
      let result;
      if (req.method==='GET' && p==='/api/accounting/documents') result={documents:documents(a.workspace_id)};
      else if (req.method==='GET' && p==='/api/accounting/reports') result=report(a.workspace_id,url.searchParams.get('from')||'',url.searchParams.get('to')||'');
      else if (req.method==='GET' && p==='/api/accounting/events') result={events:db.prepare('SELECT event_type,entity_id,detail,occurred_at,actor_id FROM accounting_events WHERE workspace_id=? ORDER BY occurred_at DESC LIMIT 500').all(a.workspace_id)};
      else if (req.method==='GET' && p==='/api/accounting/assets') result={assets:db.prepare(`SELECT a.*,COALESCE(SUM(d.amount),0) depreciated FROM asset_register a LEFT JOIN asset_depreciation d ON d.asset_id=a.id WHERE a.workspace_id=? GROUP BY a.id ORDER BY acquired DESC`).all(a.workspace_id)};
      else if (req.method==='POST' && p==='/api/accounting/assets') result=transaction(()=>{
        const name=String(b.name||'').trim().slice(0,120),date=String(b.date||''),cost=parseAmount(b.cost),residual=parseAmount(b.residual||'0'),life=Number(b.life);
        if(!name||!dateOK(date)||!cost||residual===null||residual>cost||!Number.isInteger(life)||life<1||life>1200)fail('Enter valid asset details.');
        const asset=payrollAccount(a.workspace_id,'1300','Property, plant and equipment','asset'),bank=account(a.workspace_id,'1010');
        const eid=journal(a,date,'Asset acquisition · '+name,[{account:asset,d:cost,c:0},{account:bank,d:0,c:cost}]);
        const aid=id();db.prepare('INSERT INTO asset_register VALUES(?,?,?,?,?,?,?,?)').run(aid,a.workspace_id,name,date,cost,residual,life,eid);event(a,'asset.acquired',aid,name);return{id:aid};
      });
      else if (req.method==='POST' && p==='/api/accounting/depreciation') result=transaction(()=>{
        const asset=db.prepare('SELECT * FROM asset_register WHERE id=? AND workspace_id=?').get(String(b.assetId||''),a.workspace_id),date=String(b.periodEnd||'');
        if(!asset||!dateOK(date)||date<asset.acquired)fail('Choose an asset and valid period end.');
        if(db.prepare('SELECT 1 FROM asset_depreciation WHERE asset_id=? AND substr(period_end,1,7)=?').get(asset.id,date.slice(0,7)))fail('Depreciation has already been posted for this month.');
        const used=db.prepare('SELECT COALESCE(SUM(amount),0) n FROM asset_depreciation WHERE asset_id=?').get(asset.id).n;
        const remaining=asset.cost-asset.residual-used,amount=Math.min(remaining,Math.round((asset.cost-asset.residual)/asset.life_months));
        if(amount<=0)fail('No depreciable amount remains.');
        const expense=payrollAccount(a.workspace_id,'6104','Asset depreciation expense','expense'),acc=payrollAccount(a.workspace_id,'1390','Accumulated depreciation','asset');
        const eid=journal(a,date,'Depreciation · '+asset.name,[{account:expense,d:amount,c:0},{account:acc,d:0,c:amount}]);
        const did=id();db.prepare('INSERT INTO asset_depreciation VALUES(?,?,?,?,?)').run(did,asset.id,date,amount,eid);event(a,'asset.depreciation',did,asset.name);return{id:did,amount};
      });
      else if (req.method==='GET' && p==='/api/accounting/payroll') result={
        rules:db.prepare('SELECT id,effective_from,rules_json FROM payroll_rule_versions WHERE workspace_id=? ORDER BY effective_from DESC').all(a.workspace_id),
        runs:db.prepare('SELECT id,pay_date,employee,result_json FROM payroll_runs WHERE workspace_id=? ORDER BY pay_date DESC').all(a.workspace_id)};
      else if (req.method==='GET' && p==='/api/accounting/group') {
        const end=url.searchParams.get('to')||'';if(!dateOK(end))fail('Choose a valid group reporting date.');
        const snapshots=db.prepare('SELECT * FROM group_snapshots WHERE workspace_id=? AND period_end=? ORDER BY company_name').all(a.workspace_id,end);
        const adjustments=db.prepare('SELECT * FROM group_adjustments WHERE workspace_id=? AND period_end=?').all(a.workspace_id,end);
        const totals={};const add=l=>{const x=totals[l.code]||(totals[l.code]={code:l.code,name:l.name,type:l.type,debit:0,credit:0});x.debit+=l.debit;x.credit+=l.credit;};
        snapshots.forEach(s=>JSON.parse(s.balances_json).forEach(add));adjustments.forEach(s=>JSON.parse(s.lines_json).forEach(add));
        result={snapshots:snapshots.map(s=>({id:s.id,name:s.company_name})),adjustments:adjustments.map(s=>({id:s.id,reason:s.reason})),rows:Object.values(totals)};
      }
      else if (req.method==='POST' && p==='/api/accounting/group-snapshots') result=transaction(()=>{
        const name=String(b.name||'').trim().slice(0,160),end=String(b.periodEnd||'');
        if(!name||!dateOK(end)||!Array.isArray(b.rows)||!b.rows.length)fail('Enter company, date and trial balance rows.');
        const seen=new Set(),rows=b.rows.map(l=>{const code=String(l.code||'').trim(),name=String(l.name||'').trim().slice(0,120),type=String(l.type||''),debit=parseAmount(l.debit||'0'),credit=parseAmount(l.credit||'0');
          if(!code||!name||seen.has(code)||!['asset','liability','equity','income','expense'].includes(type)||debit===null||credit===null||(debit>0&&credit>0))fail('Invalid or duplicate group account row.');seen.add(code);return{code,name,type,debit,credit};});
        if(rows.reduce((s,l)=>s+l.debit-l.credit,0)!==0)fail('The imported trial balance must balance.');
        const sid=id();db.prepare('INSERT INTO group_snapshots VALUES(?,?,?,?,?)').run(sid,a.workspace_id,name,end,JSON.stringify(rows));event(a,'group.imported',sid,name);return{id:sid};
      });
      else if (req.method==='POST' && p==='/api/accounting/group-adjustments') result=transaction(()=>{
        const end=String(b.periodEnd||''),reason=String(b.reason||'').trim().slice(0,240);
        if(!dateOK(end)||!reason||!Array.isArray(b.rows)||b.rows.length<2)fail('Enter a date, reason and at least two adjustment lines.');
        const known={};db.prepare('SELECT balances_json FROM group_snapshots WHERE workspace_id=? AND period_end=?').all(a.workspace_id,end).forEach(s=>JSON.parse(s.balances_json).forEach(l=>known[l.code]=l));
        const rows=b.rows.map(l=>{const a=known[String(l.code)],debit=parseAmount(l.debit||'0'),credit=parseAmount(l.credit||'0');if(!a||debit===null||credit===null||(debit>0)===(credit>0))fail('Use mapped group accounts and one amount per line.');return{code:a.code,name:a.name,type:a.type,debit,credit};});
        if(rows.reduce((s,l)=>s+l.debit-l.credit,0)!==0)fail('Adjustment debits and credits must balance.');
        const jid=id();db.prepare('INSERT INTO group_adjustments VALUES(?,?,?,?,?)').run(jid,a.workspace_id,end,reason,JSON.stringify(rows));event(a,'group.adjustment',jid,reason);return{id:jid};
      });
      else if (req.method==='POST' && p==='/api/accounting/payroll-rules') result=transaction(()=>{
        const effective=String(b.effectiveFrom||''),r=b.rules||{};
        if (!dateOK(effective)||!Array.isArray(r.bands)||!r.bands.length||r.bands.length>20) fail('Enter an effective date and tax bands.');
        let lower=0;
        r.bands.forEach((band,i)=>{if (!Number.isFinite(band.rate)||band.rate<0||band.rate>1|| (band.upper===null?i!==r.bands.length-1:!Number.isSafeInteger(band.upper)||band.upper<=lower)) fail('Tax bands must have increasing limits and rates between zero and one.');if(band.upper!==null)lower=band.upper;});
        if(r.bands.at(-1).upper!==null) fail('The final tax band must have no upper limit.');
        for(const key of ['napsaEmployee','napsaEmployer','nhimaEmployee','nhimaEmployer']) if(!Number.isFinite(r[key])||r[key]<0||r[key]>1)fail('Contribution rates must be between zero and one.');
        if(!Number.isSafeInteger(r.napsaBaseCeiling)||r.napsaBaseCeiling<=0)fail('Enter the applicable NAPSA earnings ceiling in ngwee.');
        const rid=id();db.prepare('INSERT INTO payroll_rule_versions VALUES(?,?,?,?)').run(rid,a.workspace_id,effective,JSON.stringify(r));event(a,'payroll.rules',rid,effective);return {id:rid};
      });
      else if (req.method==='POST' && p==='/api/accounting/payroll-run') result=transaction(()=>{
        const date=String(b.date||''),employee=String(b.employee||'').trim().slice(0,120);
        const basic=parseAmount(b.basic),allowances=parseAmount(b.allowances||'0'),overtime=parseAmount(b.overtime||'0'),deductions=parseAmount(b.deductions||'0');
        if(!dateOK(date)||!employee||[basic,allowances,overtime,deductions].some(x=>x===null))fail('Enter valid payroll amounts and date.');
        const version=db.prepare('SELECT * FROM payroll_rule_versions WHERE workspace_id=? AND effective_from<=? ORDER BY effective_from DESC LIMIT 1').get(a.workspace_id,date);
        if(!version)fail('Configure reviewed payroll rules before posting.');
        const r=JSON.parse(version.rules_json),gross=basic+allowances+overtime;
        // This preview assumes all earnings are taxable and pensionable.
        const pensionBase=Math.min(gross,r.napsaBaseCeiling),ne=Math.round(pensionBase*r.napsaEmployee),nr=Math.round(pensionBase*r.napsaEmployer);
        const he=Math.round(gross*r.nhimaEmployee),hr=Math.round(basic*r.nhimaEmployer);
        let tax=0,lower=0;for(const band of r.bands){tax+=Math.max(0,Math.min(gross,band.upper??gross)-lower)*band.rate;lower=band.upper??gross;}
        const paye=Math.round(tax),net=gross-paye-ne-he-deductions;
        if(!Number.isSafeInteger(gross)||gross<=0||net<0)fail('Deductions exceed gross pay.');
        const lines=[];const add=(code,name,type,d,c)=>{if(d||c)lines.push({account:payrollAccount(a.workspace_id,code,name,type),d,c});};
        add('6101','Salaries and wages','expense',gross,0);add('6102','Employer pension expense','expense',nr,0);add('6103','Employer health expense','expense',hr,0);
        add('2101','PAYE payable','liability',0,paye);add('2102','NAPSA payable','liability',0,ne+nr);add('2103','NHIMA payable','liability',0,he+hr);add('2104','Other payroll deductions','liability',0,deductions);add('2105','Net wages payable','liability',0,net);
        const eid=journal(a,date,'Payroll · '+employee,lines),rid=id(),result={gross,paye,employeeNapsa:ne,employerNapsa:nr,employeeNhima:he,employerNhima:hr,deductions,net};
        db.prepare('INSERT INTO payroll_runs VALUES(?,?,?,?,?,?,?)').run(rid,a.workspace_id,date,employee,version.id,JSON.stringify(result),eid);event(a,'payroll.posted',rid,employee);return {id:rid,result,journalId:eid};
      });
      else if (req.method==='POST' && p==='/api/accounting/documents') result=transaction(()=>{
        const kind=String(b.kind||''),ref=String(b.reference||'').trim().slice(0,80),party=String(b.party||'').trim().slice(0,160),date=String(b.date||''),due=String(b.due||''),n=parseAmount(b.amount);
        if (!['sale','bill'].includes(kind)||!ref||!party||!dateOK(due)||due<date||!n) fail('Enter a valid document, due date and amount.');
        const control=account(a.workspace_id,kind==='sale'?'1100':'2000');
        const contra=account(a.workspace_id,String(b.accountCode||''));
        if (!control||!contra||contra.account_type!==(kind==='sale'?'income':'expense')) fail('Choose a valid posting account.');
        const eid=journal(a,date,ref+' · '+party,kind==='sale'?[{account:control,d:n,c:0},{account:contra,d:0,c:n}]:[{account:contra,d:n,c:0},{account:control,d:0,c:n}]);
        const did=id();db.prepare('INSERT INTO accounting_documents VALUES(?,?,?,?,?,?,?,?,?,?)').run(did,a.workspace_id,kind,ref,party,date,due,n,contra.id,eid);
        event(a,'document.posted',did,ref);return {id:did,journalId:eid};
      });
      else if (req.method==='POST' && p==='/api/accounting/payments') result=transaction(()=>{
        const doc=documents(a.workspace_id).find(d=>d.id===b.documentId),n=parseAmount(b.amount),date=String(b.date||'');
        if (!doc||!n||n>doc.amount_minor-doc.paid_minor||date<doc.document_date) fail('Choose an open document and valid payment amount and date.');
        const bank=account(a.workspace_id,'1010'),control=account(a.workspace_id,doc.kind==='sale'?'1100':'2000');
        if (!bank||!control) fail('Bank or control account is missing.');
        const eid=journal(a,date,'Settlement · '+doc.reference,doc.kind==='sale'?[{account:bank,d:n,c:0},{account:control,d:0,c:n}]:[{account:control,d:n,c:0},{account:bank,d:0,c:n}]);
        const pid=id();db.prepare('INSERT INTO document_allocations VALUES(?,?,?,?,?,?)').run(pid,a.workspace_id,doc.id,n,date,eid);event(a,'payment.posted',pid,doc.reference);return {id:pid,journalId:eid};
      });
      else if (req.method==='POST' && p==='/api/accounting/notes') result=transaction(()=>{
        const end=String(b.periodEnd||''),key=String(b.key||'').trim().slice(0,100),content=String(b.content||'').slice(0,20000);
        if (!dateOK(end)||!key) fail('Enter a reporting date and note heading.');
        db.prepare('INSERT INTO statement_notes VALUES(?,?,?,?) ON CONFLICT(workspace_id,period_end,note_key) DO UPDATE SET content=excluded.content').run(a.workspace_id,end,key,content);
        event(a,'note.updated',key,end);return {ok:true};
      });
      else if (req.method==='POST' && p==='/api/accounting/close-period') result=transaction(()=>{
        const end=String(b.throughDate||'');if(!dateOK(end))fail('Enter a valid closing date.');
        db.prepare('INSERT OR IGNORE INTO period_closures VALUES(?,?)').run(a.workspace_id,end);event(a,'period.closed',end,'Posting closed through '+end);return {ok:true};
      });
      else {send(res,404,{error:'Accounting operation not found.'});return true;}
      send(res,200,result);
    } catch(e) {send(res,400,{error:String(e.message).includes('UNIQUE')?'That document reference already exists.':e.message});}
    return true;
  };
};
