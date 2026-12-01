const express=require('express');
const helmet=require('helmet');
const cors=require('cors');
const rateLimit=require('express-rate-limit');
const db=require('./config/database');
const {AppError}=require('./utils/AppError');
const security=require('./services/session-security');
const policy=require('./services/attendance-policy');
const {closeScheduled}=require('./services/duty-maintenance');
const notifications=require('./services/notification.service');
const reportService=require('./services/report.service');
const docxExport=require('./services/docx-export.service');
const assistantService=require('./services/assistant.service');
const webpushService=require('./services/webpush.service');
const app=express();
app.set('trust proxy', 1);
const wrap=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
const error=(code,message,status=400)=>{throw new AppError(code,message,status);};
const origin=()=>process.env.WEB_ORIGIN||'http://localhost:3000';
const isAllowedOrigin=(orig)=>{
 if(!orig) return true;
 if(orig === 'null') return false;
 const configured=(process.env.WEB_ORIGIN||'').split(',').map(s=>s.trim()).filter(Boolean);
 if(configured.includes('*')||process.env.NODE_ENV!=='production') return true;
 if(configured.includes(orig)||orig===origin()) return true;
 try {
  const host = new URL(orig).hostname.toLowerCase();
  if(host==='localhost'||host==='127.0.0.1'||host==='157.90.133.20') return true;
  if(host==='ai-asaas.com'||host.endsWith('.ai-asaas.com')) return true;
  if(host.endsWith('.trycloudflare.com')||host.endsWith('.loca.lt')) return true;
 } catch { return false; }
 return false;
};
const string=(value,max=150)=>{if(typeof value!=='string'||!value.trim()||value.length>max)error('VALIDATION','تحقق من الحقول المطلوبة');return value.trim();};
const integer=(value,min,max)=>{if(!Number.isInteger(value)||value<min||value>max)error('VALIDATION','قيمة رقمية خارج الحدود');return value;};
const id=value=>{const n=Number(value);if(!Number.isSafeInteger(n)||n<1)error('VALIDATION','معرف غير صالح');return n;};
const bool=value=>{if(typeof value!=='boolean')error('VALIDATION','قيمة اختيار غير صالحة');return value;};
const safeAccount=a=>{const {password_hash,...safe}=a;return safe;};
const permission=(user,p)=>user.role==='super_admin'||user.permissions.includes(p);
const scope=(user,branch)=>{if(user.role!=='super_admin'&&user.role!=='hr_admin'&&user.branch_id!==Number(branch))error('FORBIDDEN','هذا الفرع خارج صلاحيتك',403);};
const admin=(req,res,next)=>{if(req.user.role==='employee')return next(new AppError('FORBIDDEN','هذه الصفحة للإدارة',403));next();};
const allow=p=>(req,res,next)=>{if(!permission(req.user,p))return next(new AppError('FORBIDDEN','لا تملك صلاحية هذا الإجراء',403));next();};
const audit=(client,user,action,target,reason,details={})=>client.query('INSERT INTO audit_log(actor_id,action,target,reason,details) VALUES($1,$2,$3,$4,$5)',[user.id,action,String(target),reason,JSON.stringify(details)]);
const respond=(res,data)=>res.json({success:true,data});
app.disable('x-powered-by');
app.use(helmet());
app.use(cors({origin:(orig,cb)=>cb(null,isAllowedOrigin(orig)),credentials:true}));
app.use(express.json({limit:'10mb'}));
app.use(express.urlencoded({extended:true,limit:'10mb'}));
const path=require('node:path');
app.use(express.static(path.join(__dirname,'../public')));
app.use(rateLimit({windowMs:60000,max:1500,standardHeaders:true,legacyHeaders:false}));
app.use((req,res,next)=>{
 res.set('Cache-Control','no-store');
 if(!['GET','HEAD','OPTIONS'].includes(req.method)){
  const hasBody = Boolean(req.headers['content-length'] && req.headers['content-length'] !== '0');
  if(['POST','PUT','PATCH'].includes(req.method) || (hasBody && req.method !== 'DELETE')){
   if(!req.is('application/json'))return next(new AppError('CONTENT_TYPE','يلزم JSON',415));
  }
  if(req.headers.origin && !isAllowedOrigin(req.headers.origin))return next(new AppError('ORIGIN','مصدر الطلب غير مسموح',403));
  // Browser requests require an Origin; Android uses Authorization, including login protocol.
  if(!req.headers.origin&&!req.headers.authorization&&req.headers['x-asas-client']!=='android')return next(new AppError('ORIGIN','مصدر الطلب مفقود',403));
 }
 next();
});
app.get('/health',wrap(async(req,res)=>{await db.query('SELECT 1');respond(res,{service:'أساس',status:'ready'});}));
app.post('/api/auth/login',rateLimit({windowMs:900000,max:20,standardHeaders:true,legacyHeaders:false}),wrap(async(req,res)=>{
 const identifier=string(req.body.identifier,100), password=req.body.password;
 if(typeof password!=='string'||password.length>128)error('LOGIN','بيانات الدخول غير صحيحة',401);
 const result=await db.query('SELECT * FROM accounts WHERE (identifier=$1 OR LOWER(email)=LOWER($1))',[identifier]);
 const account=result.rows[0];
 const dummy='scrypt:00000000000000000000000000000000:'+ '00'.repeat(64);
 const valid=await security.verifyPassword(password,account?.password_hash||dummy);
 if(!account||!valid)error('LOGIN','بيانات الدخول غير صحيحة',401);

 if(!account.active){
  error('ACCOUNT_PENDING_APPROVAL',`حسابك (${account.name} - ${account.identifier}) قيد المراجعة وبانتظار موافقة واعتماد إدارة النظام في لوحة التحكم قبل تفعيل تسجيل الدخول.`,403);
 }

 const deviceId=req.body.device_id?String(req.body.device_id).trim():null;
 const deviceName=req.body.device_name?String(req.body.device_name).trim().slice(0,150):null;
 const phone=req.body.phone?String(req.body.phone).trim().slice(0,50):null;

 if(account.role==='employee'&&deviceId){
  const other=(await db.query('SELECT id, name FROM accounts WHERE bound_device_id=$1 AND id<>$2',[deviceId,account.id])).rows;
  if(other.length)error('DEVICE_BOUND_OTHER',`هذا الجوال مقترن بالموظف (${other[0].name}). لا يمكن استخدام نفس الجوال لأكثر من موظف منعاً للتحضير بالنيابة.`,403);
  if(account.bound_device_id&&account.bound_device_id!==deviceId){
   error('DEVICE_MISMATCH',`حسابك مقترن بجهاز آخر (${account.bound_device_name||'جوالك السابق'}). يرجى التواصل مع إدارة النظام لفك الارتباط إذا غيرت هاتفك.`,403);
  }
  if(!account.bound_device_id){
   await db.query("UPDATE accounts SET bound_device_id=$1, bound_device_name=$2, device_bound_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), phone=COALESCE(phone,$3) WHERE id=$4",[deviceId,deviceName||'هاتف ذكي',phone,account.id]);
   account.bound_device_id=deviceId;account.bound_device_name=deviceName||'هاتف ذكي';account.device_bound_at=new Date();
   if(!account.phone&&phone)account.phone=phone;
  }
 }

 const token=security.newToken();
 await db.query("INSERT INTO auth_sessions(token_hash,account_id,expires_at) VALUES($1,$2,strftime('%Y-%m-%dT%H:%M:%fZ','now','+365 days'))",[security.digest(token),account.id]);
 res.cookie('asas_session',token,{httpOnly:true,secure:process.env.NODE_ENV==='production',sameSite:'lax',maxAge:365*24*3600000,path:'/'});
 respond(res,{account:safeAccount(account),token});
}));

async function generateNextEmployeeIdentifier(client) {
 const res = await client.query(`
   SELECT identifier FROM accounts 
   WHERE identifier GLOB '[0-9]*' AND identifier NOT GLOB '*[^0-9]*'
   ORDER BY CAST(identifier AS INTEGER) DESC 
   LIMIT 1
 `);
 let nextNum = 1;
 if (res.rows.length) {
   const maxVal = parseInt(res.rows[0].identifier, 10);
   if (!isNaN(maxVal) && maxVal >= 1) {
     nextNum = maxVal + 1;
   }
 }
 return String(nextNum).padStart(3, '0');
}

app.post('/api/auth/register',rateLimit({windowMs:900000,max:15,standardHeaders:true,legacyHeaders:false}),wrap(async(req,res)=>{
 const name=string(req.body.name,100);
 const email=req.body.email?String(req.body.email).trim().toLowerCase():null;
 const phone=req.body.phone?String(req.body.phone).trim().slice(0,50):null;
 const password=req.body.password;
 if(typeof password!=='string'||password.length<6||password.length>128){
  error('VALIDATION','كلمة المرور يجب ألا تقل عن 6 خانات',400);
 }
 if(!email&&!phone){
  error('VALIDATION','يرجى إدخال البريد الإلكتروني أو رقم الهاتف',400);
 }
 const deviceId=req.body.device_id?String(req.body.device_id).trim():null;
 const deviceName=req.body.device_name?String(req.body.device_name).trim().slice(0,150):null;

 const account = await db.transaction(async c => {
  if(email){
   const dup=(await c.query('SELECT id FROM accounts WHERE LOWER(email)=$1',[email])).rows;
   if(dup.length)error('VALIDATION','البريد الإلكتروني مسجل بالفعل لموظف آخر',400);
  }

  let branchId = req.body.branch_id ? Number(req.body.branch_id) : null;
  if(!branchId){
   const defaultBranch=(await c.query('SELECT id FROM branches WHERE active=TRUE ORDER BY id ASC LIMIT 1')).rows[0];
   branchId = defaultBranch?.id;
  }
  const defaultShift=(await c.query('SELECT id FROM shifts ORDER BY id ASC LIMIT 1')).rows[0];
  if(!branchId||!defaultShift){
   error('SETUP_REQUIRED','يرجى إعداد الفروع وجداول الدوام أولاً في لوحة التحكم',500);
  }

  if(deviceId){
   const other = (await c.query('SELECT id, name FROM accounts WHERE bound_device_id=$1', [deviceId])).rows;
   if(other.length){
    error('DEVICE_BOUND_OTHER', `هذا الجوال مقترن بالموظف (${other[0].name}). لا يمكن استخدام نفس الجوال لأكثر من موظف منعاً للتحضير بالنيابة.`, 403);
   }
  }

  const identifier = await generateNextEmployeeIdentifier(c);
  const hash = await security.hashPassword(password);
  const isRemote = Boolean(req.body.is_remote);

  const insertRes = await c.query(
   `INSERT INTO accounts(identifier,name,password_hash,role,branch_id,shift_id,email,phone,bound_device_id,bound_device_name,device_bound_at,active,is_remote)
    VALUES($1,$2,$3,'employee',$4,$5,$6,$7,$8,$9,$10,FALSE,$11)
    RETURNING *`,
   [
    identifier,
    name,
    hash,
    branchId,
    defaultShift.id,
    email,
    phone,
    deviceId,
    deviceName||'هاتف ذكي',
    deviceId ? new Date() : null,
    isRemote
   ]
  );
  return insertRes.rows[0];
 });

 notifications.notifyAccountCreated(account, deviceName).catch(err=>console.error('[Notification Error] Welcome email failed:',err.message));

 respond(res,{
  pending_approval: true,
  account: safeAccount(account),
  message: `🎉 تم إرسال طلب تسجيل حسابك بنجاح! رقمك الوظيفي المبدئي هو (${account.identifier}). طلبك قيد المراجعة وبانتظار موافقة واعتماد إدارة النظام في لوحة التحكم.`
 });
}));

app.post('/api/auth/google',rateLimit({windowMs:900000,max:25,standardHeaders:true,legacyHeaders:false}),wrap(async(req,res)=>{
 const {credential,access_token,email:rawEmail,device_id,device_name,phone,name:rawName}=req.body;
 let targetEmail=null;
 let googleName=rawName?String(rawName).trim():null;
 if(access_token&&typeof access_token==='string'){
  try{
   const aRes=await fetch('https://www.googleapis.com/oauth2/v3/userinfo',{headers:{Authorization:`Bearer ${access_token}`}});
   if(aRes.ok){
    const aData=await aRes.json();
    if(aData.email)targetEmail=aData.email.toLowerCase().trim();
    if(aData.name&&!googleName)googleName=aData.name.trim();
   }
  }catch(_){}
 }
 if(!targetEmail&&credential&&typeof credential==='string'){
  try{
   const gRes=await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential));
   if(gRes.ok){
    const gData=await gRes.json();
    if(gData.email)targetEmail=gData.email.toLowerCase().trim();
    if(gData.name&&!googleName)googleName=gData.name.trim();
   }
  }catch(_){}
  if(!targetEmail){
   try{
    const parts=credential.split('.');
    if(parts.length>=2){
     const payload=JSON.parse(Buffer.from(parts[1],'base64url').toString('utf8'));
     if(payload.email)targetEmail=payload.email.toLowerCase().trim();
     if(payload.name&&!googleName)googleName=payload.name.trim();
    }
   }catch(e){}
  }
 }
 if(!targetEmail&&rawEmail&&typeof rawEmail==='string')targetEmail=rawEmail.toLowerCase().trim();
 if(!targetEmail)error('GOOGLE_AUTH','بيانات التحقق من Google غير مكتملة',400);

 const deviceId=device_id?String(device_id).trim():null;
 const deviceName=device_name?String(device_name).trim().slice(0,150):null;
 const userPhone=phone?String(phone).trim().slice(0,50):null;

 let isNew = false;
 const account = await db.transaction(async c => {
  const result = await c.query('SELECT * FROM accounts WHERE LOWER(email)=$1', [targetEmail]);
  let acc = result.rows[0];

  if(deviceId){
   const other = (await c.query('SELECT id, name FROM accounts WHERE bound_device_id=$1', [deviceId])).rows;
   if(other.length && (!acc || other[0].id !== acc.id)){
    error('DEVICE_BOUND_OTHER', `هذا الجوال مقترن بالموظف (${other[0].name}). لا يمكن استخدام نفس الجوال لأكثر من موظف منعاً للتحضير بالنيابة.`, 403);
   }
  }

  if(!acc){
   // Auto-register employee account with sequential permanent employee ID in pending approval state (active = FALSE)
   const defaultBranch=(await c.query('SELECT id FROM branches WHERE active=TRUE ORDER BY id ASC LIMIT 1')).rows[0];
   const defaultShift=(await c.query('SELECT id FROM shifts ORDER BY id ASC LIMIT 1')).rows[0];
   if(!defaultBranch||!defaultShift){
    error('SETUP_REQUIRED','يرجى إعداد الفروع وجداول الدوام أولاً في لوحة التحكم',500);
   }

   const identifier = await generateNextEmployeeIdentifier(c);
   const empName = googleName || targetEmail.split('@')[0];
   const randomPassHash = await security.hashPassword(`Asas@Auto#${Math.random().toString(36).slice(2)}${Date.now()}`);

   const insertRes = await c.query(
    `INSERT INTO accounts(identifier,name,password_hash,role,branch_id,shift_id,email,phone,bound_device_id,bound_device_name,device_bound_at,active)
     VALUES($1,$2,$3,'employee',$4,$5,$6,$7,$8,$9,$10,FALSE)
     RETURNING *`,
    [
     identifier,
     empName,
     randomPassHash,
     defaultBranch.id,
     defaultShift.id,
     targetEmail,
     userPhone,
     deviceId,
     deviceName||'هاتف ذكي',
     deviceId ? new Date() : null
    ]
   );
   acc = insertRes.rows[0];
   isNew = true;
  } else {
   if(!acc.active){
    error('ACCOUNT_PENDING_APPROVAL',`حسابك (${acc.name} - ${acc.identifier}) قيد المراجعة وبانتظار موافقة واعتماد إدارة النظام في لوحة التحكم قبل تفعيل تسجيل الدخول.`,403);
   }
   if(acc.role==='employee'&&deviceId){
    if(acc.bound_device_id&&acc.bound_device_id!==deviceId){
     error('DEVICE_MISMATCH',`حسابك مقترن بجهاز آخر (${acc.bound_device_name||'جوالك السابق'}). يرجى التواصل مع إدارة النظام لفك الارتباط.`,403);
    }
    if(!acc.bound_device_id){
     await c.query("UPDATE accounts SET bound_device_id=$1, bound_device_name=$2, device_bound_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), phone=COALESCE(phone,$3) WHERE id=$4",[deviceId,deviceName||'هاتف ذكي',userPhone,acc.id]);
     acc.bound_device_id=deviceId;
     acc.bound_device_name=deviceName||'هاتف ذكي';
     acc.device_bound_at=new Date();
     if(!acc.phone&&userPhone)acc.phone=userPhone;
    }
   }
  }
  return acc;
 });

 if(isNew){
  notifications.notifyAccountCreated(account,deviceName).catch(err=>console.error('[Notification Error] Welcome email failed:',err.message));
  return respond(res,{
   pending_approval: true,
   account: safeAccount(account),
   message: `🎉 تم إرسال طلب تسجيل حسابك بنجاح! رقمك الوظيفي المبدئي هو (${account.identifier}). طلبك قيد المراجعة وبانتظار موافقة واعتماد إدارة النظام في لوحة التحكم.`
  });
 }

 const token=security.newToken();
 await db.query("INSERT INTO auth_sessions(token_hash,account_id,expires_at) VALUES($1,$2,strftime('%Y-%m-%dT%H:%M:%fZ','now','+365 days'))",[security.digest(token),account.id]);
 res.cookie('asas_session',token,{httpOnly:true,secure:process.env.NODE_ENV==='production',sameSite:'lax',maxAge:365*24*3600000,path:'/'});
 respond(res,{
  account:safeAccount(account),
  token,
  is_new:false,
  message:`مرحباً بعودتك! رقمك الوظيفي: (${account.identifier})`
 });
}));

app.get('/api/settings',wrap(async(req,res)=>{
 const settingsRows = (await db.query('SELECT key, value FROM system_settings')).rows;
 const settingsMap = {};
 for(const row of settingsRows) settingsMap[row.key] = row.value;
 const branches = (await db.query('SELECT id, name FROM branches WHERE active=TRUE ORDER BY id ASC')).rows;
 respond(res,{
  company_name: settingsMap.company_name || 'شركة أساس الذكاء الاصطناعي (AI-ASAAS)',
  timezone: settingsMap.timezone || 'Asia/Aden',
  max_gps_accuracy: Number(settingsMap.max_gps_accuracy || 250),
  support_contact: settingsMap.support_contact || '+967 770000000',
  duty_reminder_enabled: settingsMap.duty_reminder_enabled !== 'false',
  duty_reminder_interval_hours: Number(settingsMap.duty_reminder_interval_hours || 2),
  branches,
 });
}));

app.get('/api/push/public-key', (req, res) => {
 respond(res, { publicKey: webpushService.getPublicKey() });
});

app.use('/api',wrap(async(req,res,next)=>{
 const cookie=(req.headers.cookie||'').split(';').map(x=>x.trim()).find(x=>x.startsWith('asas_session='))?.slice(13);
 const token=req.headers.authorization?.startsWith('Bearer ')?req.headers.authorization.slice(7):cookie;
 if(!token||token.length>256)error('UNAUTHORIZED','يرجى تسجيل الدخول',401);
 const {rows}=await db.query("SELECT a.* FROM auth_sessions s JOIN accounts a ON a.id=s.account_id WHERE s.token_hash=$1 AND s.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') AND a.active=TRUE",[security.digest(token)]);
 if(!rows[0])error('UNAUTHORIZED','انتهت الجلسة؛ سجل الدخول مجدداً',401);
 req.user=rows[0];req.tokenHash=security.digest(token);next();
}));
app.get('/api/auth/me',(req,res)=>respond(res,safeAccount(req.user)));
app.post('/api/auth/logout',wrap(async(req,res)=>{
 await db.query('DELETE FROM auth_sessions WHERE token_hash=$1',[req.tokenHash]);
 res.clearCookie('asas_session',{path:'/'});
 res.clearCookie('asas_session',{path:'/api'});
 respond(res,{logged_out:true});
}));

app.post('/api/push/subscribe',wrap(async(req,res)=>{
 const sub=req.body?.subscription;
 if(!sub)error('VALIDATION','بيانات الاشتراك في الإشعارات مطلوبة');
 await webpushService.saveSubscription(db, req.user.id, sub, req.headers['user-agent']);
 respond(res,{success:true,message:'تم تفعيل إشعارات الهاتف بنجاح'});
}));

app.post('/api/push/unsubscribe',wrap(async(req,res)=>{
 const endpoint=req.body?.endpoint;
 if(endpoint)await webpushService.removeSubscription(db, endpoint);
 respond(res,{success:true,message:'تم إلغاء الاشتراك في الإشعارات'});
}));

app.get('/api/admin/branches',admin,wrap(async(req,res)=>{
 const broad=['super_admin','hr_admin'].includes(req.user.role);
 respond(res,(await db.query('SELECT * FROM branches WHERE ($1=1 OR id=$2) ORDER BY id',[broad,req.user.branch_id])).rows);
}));
app.get('/api/admin/my-ip',admin,(req,res)=>{
 const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || req.ip || '').split(',')[0].trim().replace(/^::ffff:/, '');
 respond(res, { ip });
});
function parseIpV4(ipStr) {
 if (!ipStr || typeof ipStr !== 'string') return null;
 const clean = ipStr.trim().replace(/^::ffff:/, '');
 const parts = clean.split('.');
 if (parts.length === 4 && parts.every(p => /^\d+$/.test(p) && Number(p) >= 0 && Number(p) <= 255)) {
  return ((Number(parts[0]) << 24) | (Number(parts[1]) << 16) | (Number(parts[2]) << 8) | Number(parts[3])) >>> 0;
 }
 return null;
}
function isIpInSubnet(ipStr, subnetStr) {
 const cleanIp = (ipStr || '').trim().replace(/^::ffff:/, '');
 const cleanSubnet = (subnetStr || '').trim().replace(/^::ffff:/, '');
 if (!cleanIp || !cleanSubnet) return false;
 if (cleanSubnet === '*' || cleanSubnet === cleanIp) return true;
 if (cleanSubnet.endsWith('.*')) {
  const prefix = cleanSubnet.slice(0, -1);
  return cleanIp.startsWith(prefix);
 }
 if (cleanSubnet.includes('/')) {
  const [range, bitsStr] = cleanSubnet.split('/');
  const bits = parseInt(bitsStr, 10);
  const ipNum = parseIpV4(cleanIp);
  const rangeNum = parseIpV4(range);
  if (ipNum !== null && rangeNum !== null && !isNaN(bits) && bits >= 0 && bits <= 32) {
   if (bits === 0) return true;
   const mask = ((0xFFFFFFFF << (32 - bits)) >>> 0);
   return ((ipNum & mask) >>> 0) === ((rangeNum & mask) >>> 0);
  }
 }
 return cleanIp.toLowerCase() === cleanSubnet.toLowerCase();
}
function verifyBranchNetwork(branch, clientIp, clientSsid, clientBssid) {
 if (!branch || !branch.network_attendance_enabled) {
  return { enabled: false, matched: false, reason: 'network_disabled' };
 }
 const cleanIp = (clientIp || '').trim().replace(/^::ffff:/, '');
 let ipMatched = false, matchedRule = '';
 if (branch.allowed_ips && branch.allowed_ips.trim()) {
  const rules = branch.allowed_ips.split(/[,\n;]+/).map(s => s.trim()).filter(Boolean);
  for (const rule of rules) {
   if (isIpInSubnet(cleanIp, rule)) {
    ipMatched = true;
    matchedRule = rule;
    break;
   }
  }
 }
 let ssidMatched = false;
 if (branch.wifi_ssid && branch.wifi_ssid.trim() && clientSsid) {
  const allowedSsids = branch.wifi_ssid.split(/[,\n;]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
  const cSsid = String(clientSsid).trim().toLowerCase();
  if (allowedSsids.includes(cSsid) || allowedSsids.some(s => cSsid.includes(s) || s.includes(cSsid))) {
   ssidMatched = true;
  }
 }
 let bssidMatched = false;
 if (branch.wifi_bssid && branch.wifi_bssid.trim() && clientBssid) {
  const allowedBssids = branch.wifi_bssid.split(/[,\n;]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
  const cBssid = String(clientBssid).trim().toLowerCase();
  if (allowedBssids.includes(cBssid)) {
   bssidMatched = true;
  }
 }
 const hasIpRules = Boolean(branch.allowed_ips && branch.allowed_ips.trim());
 const hasSsidRules = Boolean(branch.wifi_ssid && branch.wifi_ssid.trim());
 let matched = false;
 if (hasIpRules && hasSsidRules) {
  matched = ipMatched || ssidMatched;
 } else if (hasIpRules) {
  matched = ipMatched;
 } else if (hasSsidRules) {
  matched = ssidMatched;
 } else {
  matched = true;
 }
 return {
  enabled: true,
  matched,
  clientIp: cleanIp,
  matchedRule: matchedRule || (ssidMatched ? branch.wifi_ssid : ''),
  ipMatched,
  ssidMatched,
  bssidMatched,
  mode: branch.network_mode || 'network_or_gps'
 };
}
function branchInput(b){
 const name=string(b.name);
 for(const [k,limit] of [['latitude',90],['longitude',180]])if(typeof b[k]!=='number'||!Number.isFinite(b[k])||Math.abs(b[k])>limit)error('VALIDATION','إحداثيات غير صالحة');
 const entry=integer(b.entry_radius,10,1000),exit=integer(b.exit_radius,entry+1,2000);
 const networkEnabled = Boolean(b.network_attendance_enabled);
 const wifiSsid = typeof b.wifi_ssid === 'string' ? b.wifi_ssid.trim().slice(0, 300) : '';
 const wifiBssid = typeof b.wifi_bssid === 'string' ? b.wifi_bssid.trim().slice(0, 150) : '';
 const allowedIps = typeof b.allowed_ips === 'string' ? b.allowed_ips.trim().slice(0, 1000) : '';
 const networkMode = ['network_or_gps', 'network_and_gps', 'network_only'].includes(b.network_mode) ? b.network_mode : 'network_or_gps';
 return [
  name,
  b.latitude,
  b.longitude,
  entry,
  exit,
  integer(b.max_accuracy,1,500),
  integer(b.exit_samples,2,10),
  integer(b.exit_delay_seconds,30,600),
  bool(b.active),
  networkEnabled,
  wifiSsid,
  wifiBssid,
  allowedIps,
  networkMode
 ];
}
app.post('/api/admin/branches',admin,allow('locations.write'),wrap(async(req,res)=>{
 if(!['super_admin','hr_admin'].includes(req.user.role))error('FORBIDDEN','إنشاء فرع يحتاج إدارة مركزية',403);
 const values=branchInput(req.body),reason=string(req.body.reason,500);
 respond(res,await db.transaction(async c=>{const r=await c.query('INSERT INTO branches(name,latitude,longitude,entry_radius,exit_radius,max_accuracy,exit_samples,exit_delay_seconds,active,network_attendance_enabled,wifi_ssid,wifi_bssid,allowed_ips,network_mode) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *',values);await audit(c,req.user,'branch.create',r.rows[0].id,reason);return r.rows[0];}));
}));
app.put('/api/admin/branches/:id',admin,allow('locations.write'),wrap(async(req,res)=>{
 const branchId=id(req.params.id);scope(req.user,branchId);const values=branchInput(req.body),reason=string(req.body.reason,500);
 respond(res,await db.transaction(async c=>{
 const old=(await c.query('SELECT * FROM branches WHERE id=$1',[branchId])).rows[0];if(!old)error('NOT_FOUND','الموقع غير موجود',404);
 const r=await c.query('UPDATE branches SET name=$1,latitude=$2,longitude=$3,entry_radius=$4,exit_radius=$5,max_accuracy=$6,exit_samples=$7,exit_delay_seconds=$8,active=$9,network_attendance_enabled=$10,wifi_ssid=$11,wifi_bssid=$12,allowed_ips=$13,network_mode=$14,location_revision=location_revision+1 WHERE id=$15 RETURNING *',[...values,branchId]);
 await c.query('UPDATE duty_records SET exit_candidate=NULL WHERE branch_id=$1',[branchId]);await audit(c,req.user,'branch.update',branchId,reason,{before:old,after:r.rows[0]});return r.rows[0];}));
}));
app.get('/api/admin/branches/:id/qr',admin,allow('qr.manage'),wrap(async(req,res)=>{
 const branchId=id(req.params.id);scope(req.user,branchId);const branch=(await db.query('SELECT * FROM branches WHERE id=$1 AND active=TRUE',[branchId])).rows[0];
 if(!branch)error('NOT_FOUND','الموقع غير مفعل',404);
 const now=new Date();
 const tokenEnter=policy.issueQr(branch,process.env.QR_SECRET,now,'enter');
 const tokenExit=policy.issueQr(branch,process.env.QR_SECRET,now,'exit');
 const reqHost = req.headers['x-forwarded-host'] || req.headers['host'];
 const reqProto = req.headers['x-forwarded-proto'] || 'https';
 const base = reqHost ? `${reqProto}://${reqHost}` : (process.env.APP_URL || 'https://attendance.ai-asaas.com');
 respond(res,{
  day:policy.localDay(now),
  branch:branch.name,
  branch_id:branch.id,
  token:tokenEnter,
  url:`${base}/asas?branch=${branch.id}&action=enter#qr=${tokenEnter}`,
  enter:{
   token:tokenEnter,
   action:'enter',
   label:'رمز تسجيل الدخول والعودة (مخصص للحضور فقط)',
   url:`${base}/asas?branch=${branch.id}&action=enter#qr=${tokenEnter}`,
   html_url:`${base}/asas?branch=${branch.id}&action=enter#qr=${tokenEnter}`
  },
  exit:{
   token:tokenExit,
   action:'exit',
   label:'رمز تسجيل الخروج والانصراف (مخصص للانصراف فقط)',
   url:`${base}/asas?branch=${branch.id}&action=exit#qr=${tokenExit}`,
   html_url:`${base}/asas?branch=${branch.id}&action=exit#qr=${tokenExit}`
  }
 });
}));
app.post('/api/admin/branches/:id/qr/revoke',admin,allow('qr.manage'),wrap(async(req,res)=>{
 const branchId=id(req.params.id);scope(req.user,branchId);const reason=string(req.body.reason,500);
 await db.transaction(async c=>{const r=await c.query('UPDATE branches SET qr_revision=qr_revision+1 WHERE id=$1 RETURNING id',[branchId]);if(!r.rows.length)error('NOT_FOUND','الموقع غير موجود',404);await audit(c,req.user,'qr.revoke',branchId,reason);});respond(res,{revoked:true});
}));

app.get('/api/admin/shifts',admin,wrap(async(req,res)=>respond(res,(await db.query('SELECT * FROM shifts ORDER BY id')).rows)));
function shiftInput(b){
 policy.parseTime(b.start_time);policy.parseTime(b.end_time);if(b.start_time===b.end_time)error('VALIDATION','حدد وقت بداية ونهاية مختلفين');
 if(!Array.isArray(b.work_days)||!b.work_days.length||b.work_days.some(x=>!Number.isInteger(x)||x<0||x>6))error('VALIDATION','حدد أيام الدوام');
 if(!['actual_exit','scheduled'].includes(b.close_policy))error('VALIDATION','سياسة الإغلاق غير صالحة');
 return [string(b.name),b.start_time,b.end_time,[...new Set(b.work_days)],integer(b.grace_minutes,0,120),b.close_policy,bool(b.deduct_away)];
}
app.post('/api/admin/shifts',admin,allow('shifts.write'),wrap(async(req,res)=>{
 const values=shiftInput(req.body);respond(res,await db.transaction(async c=>{const r=await c.query('INSERT INTO shifts(name,start_time,end_time,work_days,grace_minutes,close_policy,deduct_away) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',values);await audit(c,req.user,'shift.create',r.rows[0].id,'إنشاء جدول');return r.rows[0];}));
}));
app.put('/api/admin/shifts/:id',admin,allow('shifts.write'),wrap(async(req,res)=>{
 const values=shiftInput(req.body),reason=string(req.body.reason,500);
 respond(res,await db.transaction(async c=>{const r=await c.query('UPDATE shifts SET name=$1,start_time=$2,end_time=$3,work_days=$4,grace_minutes=$5,close_policy=$6,deduct_away=$7 WHERE id=$8 RETURNING *',[...values,id(req.params.id)]);if(!r.rows.length)error('NOT_FOUND','الجدول غير موجود',404);await audit(c,req.user,'shift.update',req.params.id,reason,{policy_snapshot:'Existing duty records unchanged'});return r.rows[0];}));
}));
app.delete('/api/admin/shifts/:id',admin,allow('shifts.write'),wrap(async(req,res)=>{
 const shiftId=id(req.params.id);
 const assigned=(await db.query('SELECT COUNT(*) AS cnt FROM accounts WHERE shift_id=$1',[shiftId])).rows[0].cnt;
 if(assigned>0)error('VALIDATION',`لا يمكن حذف هذا الدوام لأنه مرتبط بـ ${assigned} موظف حالياً. يرجى تعديل دوام الموظفين أولاً.`,409);
 const totalShifts=(await db.query('SELECT COUNT(*) AS cnt FROM shifts')).rows[0].cnt;
 if(totalShifts<=1)error('VALIDATION','يجب أن يبقى جدول دوام واحد على الأقل في النظام.',400);
 await db.transaction(async c=>{
  const r=await c.query('DELETE FROM shifts WHERE id=$1 RETURNING name',[shiftId]);
  if(!r.rows.length)error('NOT_FOUND','جدول الدوام غير موجود',404);
  await audit(c,req.user,'shift.delete',shiftId,`حذف جدول الدوام (${r.rows[0].name})`);
 });
 respond(res,{deleted:true,message:'تم حذف جدول الدوام بنجاح'});
}));

app.get('/api/admin/accounts',admin,allow('employees.read'),wrap(async(req,res)=>{
 const broad=['super_admin','hr_admin'].includes(req.user.role);
 const todayAden = policy.localDay();
 const rows=(await db.query(`
   SELECT 
     a.id, a.identifier, a.name, a.email, a.phone, a.bound_device_id, a.bound_device_name, a.device_bound_at,
     a.role, a.branch_id, a.shift_id, a.department_id, a.permissions, a.active, a.is_remote,
     b.name AS branch_name,
     s.name AS shift_name,
     dr.state AS today_state,
     dr.first_in AS today_first_in,
     dr.last_out AS today_last_out,
     dr.late_minutes AS today_late_minutes,
     lr.id AS active_leave_id
   FROM accounts a
   LEFT JOIN branches b ON b.id = a.branch_id
   LEFT JOIN shifts s ON s.id = a.shift_id
   LEFT JOIN duty_records dr ON dr.id = (
     SELECT d.id
     FROM duty_records d
     WHERE d.employee_id = a.id AND date(d.shift_start, '+3 hours') = $3
     ORDER BY d.shift_start DESC LIMIT 1
   )
   LEFT JOIN leave_requests lr ON lr.id = (
     SELECT l.id
     FROM leave_requests l
     WHERE l.employee_id = a.id AND l.status = 'approved' AND $3 BETWEEN substr(l.from_date, 1, 10) AND substr(l.to_date, 1, 10)
     LIMIT 1
   )
   WHERE ($1=1 OR a.branch_id=$2)
   ORDER BY a.active ASC, a.id DESC LIMIT 1000
 `, [broad, req.user.branch_id, todayAden])).rows;

 const accounts = rows.map(r => {
   let attendance_status = 'absent';
   let attendance_label = 'لم يسجل حضور اليوم';
   if (r.active_leave_id) {
     attendance_status = 'leave';
     attendance_label = 'في إجازة رسمية';
   } else if (r.today_state === 'inside') {
     attendance_status = 'inside';
     attendance_label = r.is_remote ? 'حاضر الآن (عن بعد)' : 'حاضر الآن';
   } else if (r.today_state === 'outside' || r.today_state === 'closed') {
     attendance_status = 'outside';
     attendance_label = r.is_remote ? 'تم الانصراف (عن بعد)' : 'تم الانصراف';
   }
   return {
     ...r,
     attendance_status,
     attendance_label
   };
 });
 respond(res, accounts);
}));
app.post('/api/admin/accounts',admin,allow('employees.write'),wrap(async(req,res)=>{
 const b=req.body,role=b.role||'employee';if(!['employee','viewer','hr_admin','branch_manager','super_admin'].includes(role))error('VALIDATION','دور غير صالح');
 if(role!=='employee'&&req.user.role!=='super_admin')error('FORBIDDEN','إنشاء حساب إداري لمدير النظام فقط',403);
 const branchId=b.branch_id?id(b.branch_id):null,shiftId=b.shift_id?id(b.shift_id):null;
 if(role==='employee'&&(!branchId||!shiftId))error('VALIDATION','حدد الفرع وجدول الدوام');
 if(branchId)scope(req.user,branchId);
 const permissions=b.permissions||[];
 if(permissions.some(p=>!/^[a-zA-Z0-9_.-]{2,60}$/.test(p)))error('VALIDATION','صيغة الصلاحية غير صالحة');
 if(permissions.length && req.user.role!=='super_admin' && !permission(req.user,'employees.write'))error('FORBIDDEN','تعيين الصلاحيات لمدير النظام أو مسؤول الموظفين',403);
 const email=b.email?String(b.email).trim().toLowerCase():null;
 const phone=b.phone?String(b.phone).trim():null;
 let hash;try{hash=await security.hashPassword(b.password);}catch(e){error('VALIDATION',e.message);}
 respond(res,await db.transaction(async c=>{
  if(email){
   const dup=(await c.query('SELECT id FROM accounts WHERE LOWER(email)=$1',[email])).rows;
   if(dup.length)error('VALIDATION','البريد الإلكتروني مسجل لموظف آخر بالفعل');
  }
  let identifier = b.identifier ? string(b.identifier,100).trim() : '';
  if(!identifier){
   identifier = await generateNextEmployeeIdentifier(c);
  }
  const isRemote = Boolean(b.is_remote);
  const r=await c.query('INSERT INTO accounts(identifier,name,password_hash,role,branch_id,shift_id,permissions,email,phone,is_remote) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id,identifier,name,email,phone,bound_device_id,bound_device_name,device_bound_at,role,branch_id,shift_id,permissions,active,is_remote',[identifier,string(b.name),hash,role,branchId,shiftId,permissions,email,phone,isRemote]);
  await audit(c,req.user,'account.create',r.rows[0].id,'إضافة حساب');return r.rows[0];
 }));
}));
app.patch('/api/admin/accounts/:id',admin,allow('employees.write'),wrap(async(req,res)=>{
 const accountId=id(req.params.id),b=req.body,reason=string(b.reason,500);
 respond(res,await db.transaction(async c=>{
  const account=(await c.query('SELECT * FROM accounts WHERE id=$1',[accountId])).rows[0];if(!account)error('NOT_FOUND','الحساب غير موجود',404);
  if(account.role!=='employee'&&req.user.role!=='super_admin')error('FORBIDDEN','تعديل الإدارة لمدير النظام فقط',403);
  if(accountId===req.user.id&&b.active===false)error('VALIDATION','لا يمكنك تعطيل حسابك الحالي');
  if(account.branch_id)scope(req.user,account.branch_id);
  const active=b.active===undefined?account.active:bool(b.active);
  const branchId=b.branch_id===undefined?account.branch_id:id(b.branch_id),shiftId=b.shift_id===undefined?account.shift_id:id(b.shift_id);
  if(branchId)scope(req.user,branchId);
  const open=await c.query("SELECT id FROM duty_records WHERE employee_id=$1 AND state='inside'",[accountId]);
  if(open.rows.length&&(branchId!==account.branch_id||shiftId!==account.shift_id))error('OPEN_DUTY','أغلق الحضور قبل تغيير فرع الموظف أو دوامه',409);
  const permissions=b.permissions===undefined?account.permissions:b.permissions;
  if(b.permissions!==undefined){
    if(permissions.some(p=>!/^[a-zA-Z0-9_.-]{2,60}$/.test(p)))error('VALIDATION','صيغة الصلاحية غير صالحة');
    if(req.user.role!=='super_admin'&&!permission(req.user,'employees.write'))error('FORBIDDEN','تعديل الصلاحيات لمدير النظام أو مسؤول الموظفين',403);
   }
   const role=(b.role && req.user.role==='super_admin' && ['employee','viewer','hr_admin','branch_manager','super_admin'].includes(b.role)) ? b.role : account.role;
  const name=b.name!==undefined?string(b.name):account.name;
  const email=b.email!==undefined?(b.email?String(b.email).trim().toLowerCase():null):account.email;
  const phone=b.phone!==undefined?(b.phone?String(b.phone).trim():null):account.phone;
  if(email&&email!==account.email){
   const dup=(await c.query('SELECT id FROM accounts WHERE LOWER(email)=$1 AND id<>$2',[email,accountId])).rows;
   if(dup.length)error('VALIDATION','البريد الإلكتروني مسجل لموظف آخر بالفعل');
  }
  let identifier = account.identifier;
  if(b.identifier !== undefined && b.identifier !== null){
   const newId = string(b.identifier, 100).trim();
   if(!newId) error('VALIDATION', 'الرقم الوظيفي لا يمكن أن يكون فارغاً');
   if(newId !== account.identifier){
    if(req.user.role !== 'super_admin') error('FORBIDDEN', 'إعادة ترقيم أو تعديل الرقم الوظيفي لمدير النظام (السوبر أدمن) فقط', 403);
    const dupId = (await c.query('SELECT id FROM accounts WHERE identifier=$1 AND id<>$2', [newId, accountId])).rows;
    if(dupId.length) error('VALIDATION', `الرقم الوظيفي (${newId}) مستخدم لموظف آخر بالفعل`);
    identifier = newId;
   }
  }
  let hash=account.password_hash;if(b.password){try{hash=await security.hashPassword(b.password);}catch(e){error('VALIDATION',e.message);}}
  const isRemote = b.is_remote === undefined ? account.is_remote : Boolean(b.is_remote);
  await c.query('UPDATE accounts SET active=$1,branch_id=$2,shift_id=$3,permissions=$4,password_hash=$5,name=$6,email=$7,phone=$8,role=$9,is_remote=$10,identifier=$11 WHERE id=$12',[active,branchId,shiftId,permissions,hash,name,email,phone,role,isRemote,identifier,accountId]);
  if(!active||b.password)await c.query('DELETE FROM auth_sessions WHERE account_id=$1',[accountId]);
  await audit(c,req.user,'account.update',accountId,reason,{active,branch_id:branchId,shift_id:shiftId,permissions,password_changed:!!b.password,email,phone,previous_identifier:account.identifier,identifier});return {updated:true};
 }));
}));
app.post('/api/admin/accounts/:id/reset-device',admin,allow('employees.write'),wrap(async(req,res)=>{
 const accountId=id(req.params.id),reason=string(req.body.reason||'فك ارتباط الجهاز بطلب من الإدارة',500);
 respond(res,await db.transaction(async c=>{
  const acc=(await c.query('SELECT * FROM accounts WHERE id=$1',[accountId])).rows[0];if(!acc)error('NOT_FOUND','الحساب غير موجود',404);
  if(acc.branch_id)scope(req.user,acc.branch_id);
  await c.query('UPDATE accounts SET bound_device_id=NULL, bound_device_name=NULL, device_bound_at=NULL WHERE id=$1',[accountId]);
  await c.query('DELETE FROM auth_sessions WHERE account_id=$1',[accountId]);
  await audit(c,req.user,'account.reset_device',accountId,reason,{previous_device:acc.bound_device_name,previous_device_id:acc.bound_device_id});
  return {reset:true,message:`تم فك ارتباط الجهاز للموظف (${acc.name}) بنجاح. يمكنه الآن تسجيل الدخول من جهازه الجديد.`};
 }));
}));

app.post('/api/admin/accounts/:id/approve',admin,allow('employees.write'),wrap(async(req,res)=>{
 const accountId=id(req.params.id);
 const b=req.body||{};
 const reason=string(b.reason||'اعتماد وتفعيل حساب الموظف من لوحة التحكم',500);
 respond(res,await db.transaction(async c=>{
  const acc=(await c.query('SELECT * FROM accounts WHERE id=$1',[accountId])).rows[0];
  if(!acc)error('NOT_FOUND','الحساب غير موجود',404);
  if(acc.branch_id)scope(req.user,acc.branch_id);

  const branchId = b.branch_id ? id(b.branch_id) : acc.branch_id;
  const shiftId = b.shift_id ? id(b.shift_id) : acc.shift_id;
  const role = (b.role && req.user.role==='super_admin' && ['employee','viewer','hr_admin','branch_manager','super_admin'].includes(b.role)) ? b.role : acc.role;

  const isRemote = b.is_remote !== undefined ? Boolean(b.is_remote) : Boolean(acc.is_remote);
  await c.query('UPDATE accounts SET active=TRUE, branch_id=$1, shift_id=$2, role=$3, is_remote=$4 WHERE id=$5',[branchId,shiftId,role,isRemote,accountId]);
  await audit(c,req.user,'account.approve',accountId,reason,{previous_active:acc.active,branch_id:branchId,shift_id:shiftId,role,is_remote:isRemote});

  const updated=(await c.query('SELECT a.id, a.identifier, a.name, a.email, a.phone, a.role, a.branch_id, a.shift_id, a.active, a.is_remote, b.name as branch_name, s.name as shift_name FROM accounts a LEFT JOIN branches b ON b.id=a.branch_id LEFT JOIN shifts s ON s.id=a.shift_id WHERE a.id=$1',[accountId])).rows[0];
  return {approved:true,account:updated,message:`تم اعتماد وتفعيل حساب الموظف (${updated.name}) بنجاح. يمكنه الآن تسجيل الدخول.`};
 }));
}));

app.delete('/api/admin/accounts/:id',admin,allow('employees.write'),wrap(async(req,res)=>{
 const accountId=id(req.params.id);
 if(accountId===req.user.id)error('VALIDATION','لا يمكنك حذف حسابك الحالي');
 respond(res,await db.transaction(async c=>{
  const account=(await c.query('SELECT * FROM accounts WHERE id=$1',[accountId])).rows[0];
  if(!account)error('NOT_FOUND','الحساب غير موجود',404);
  if(account.role!=='employee'&&req.user.role!=='super_admin')error('FORBIDDEN','حذف الحسابات الإدارية لمدير النظام فقط',403);
  if(account.branch_id)scope(req.user,account.branch_id);

  await c.query('UPDATE audit_log SET actor_id=NULL WHERE actor_id=$1',[accountId]);
  await c.query('UPDATE leave_requests SET reviewed_by=NULL WHERE reviewed_by=$1',[accountId]);
  await c.query('UPDATE announcements SET sender_id=NULL WHERE sender_id=$1',[accountId]);

  await c.query('DELETE FROM auth_sessions WHERE account_id=$1',[accountId]);
  await c.query('DELETE FROM leave_requests WHERE employee_id=$1',[accountId]);
  await c.query('DELETE FROM attendance_events WHERE employee_id=$1',[accountId]);
  await c.query('DELETE FROM duty_records WHERE employee_id=$1',[accountId]);
  await c.query('DELETE FROM accounts WHERE id=$1',[accountId]);

  await audit(c,req.user,'account.delete',accountId,`حذف حساب الموظف (${account.name})`,{account_name:account.name,identifier:account.identifier});
  return {deleted:true,message:`تم حذف حساب الموظف (${account.name}) بنجاح`};
 }));
}));

app.put('/api/auth/profile',wrap(async(req,res)=>{
 const {current_password,new_password,avatar,phone}=req.body;
 const accountId=req.user.id;
 respond(res,await db.transaction(async c=>{
  const acc=(await c.query('SELECT * FROM accounts WHERE id=$1',[accountId])).rows[0];
  if(!acc)error('NOT_FOUND','المستخدم غير موجود',404);

  let newHash=acc.password_hash;
  if(new_password){
   if(acc.password_hash && current_password){
    const valid=await security.verifyPassword(current_password,acc.password_hash);
    if(!valid)error('VALIDATION','كلمة المرور الحالية غير صحيحة',400);
   } else if (acc.password_hash && !current_password && req.user.role !== 'super_admin') {
    error('VALIDATION','يرجى إدخال كلمة المرور الحالية لتأكيد التغيير',400);
   }
   if(typeof new_password!=='string'||new_password.length<6)error('VALIDATION','يجب ألا تقل كلمة المرور عن 6 خانات',400);
   newHash=await security.hashPassword(new_password);
  }

  const newAvatar = avatar !== undefined ? (typeof avatar === 'string' ? avatar.trim().slice(0, 1000000) : null) : acc.avatar;
  const newPhone = phone !== undefined ? (phone ? String(phone).trim().slice(0, 50) : null) : acc.phone;

  const updated=(await c.query('UPDATE accounts SET password_hash=$1, avatar=$2, phone=$3 WHERE id=$4 RETURNING *',[newHash,newAvatar,newPhone,accountId])).rows[0];
  req.user=updated;
  return safeAccount(updated);
 }));
}));

app.get('/api/announcements',wrap(async(req,res)=>{
 const currentUserId = req.user?.id || null;
 const {rows}=await db.query(`
   SELECT a.*, acc.name as sender_name,
          CASE WHEN ar.read_at IS NOT NULL THEN 1 ELSE 0 END as is_read
   FROM announcements a 
   LEFT JOIN accounts acc ON acc.id = a.sender_id 
   LEFT JOIN announcement_reads ar ON ar.announcement_id = a.id AND ar.account_id = $1
   WHERE a.active = TRUE 
   ORDER BY a.created_at DESC 
   LIMIT 50
 `, [currentUserId]);
 respond(res, rows.map(r => ({ ...r, is_read: Boolean(r.is_read) })));
}));

app.post('/api/announcements/mark-read',wrap(async(req,res)=>{
 if (!req.user?.id) error('UNAUTHORIZED', 'يرجى تسجيل الدخول', 401);
 const annId = req.body?.id ? id(req.body.id) : null;
 const nowIso = new Date().toISOString();
 if (annId) {
   await db.query(`
     INSERT INTO announcement_reads(account_id, announcement_id, read_at)
     VALUES($1, $2, $3)
     ON CONFLICT(account_id, announcement_id) DO UPDATE SET read_at = excluded.read_at
   `, [req.user.id, annId, nowIso]);
 } else {
   await db.query(`
     INSERT INTO announcement_reads(account_id, announcement_id, read_at)
     SELECT $1, a.id, $2
     FROM announcements a
     WHERE a.active = TRUE
     ON CONFLICT(account_id, announcement_id) DO UPDATE SET read_at = excluded.read_at
   `, [req.user.id, nowIso]);
 }
 respond(res, { success: true, message: 'تم تحديث حالة قراءة التعميمات بنجاح' });
}));

app.post('/api/admin/announcements',admin,wrap(async(req,res)=>{
 const {title,content,priority='normal',send_email=false}=req.body;
 if(!title||!title.trim())error('VALIDATION','عنوان التعميم مطلوب');
 if(!content||!content.trim())error('VALIDATION','نص التعميم مطلوب');

 const cleanTitle=string(title,250);
 const cleanContent=string(content,5000);
 const cleanPriority=['normal','important','urgent'].includes(priority)?priority:'normal';

 const inserted=await db.transaction(async c=>{
  const r=await c.query(
   `INSERT INTO announcements(title,content,priority,sender_id,sender_name,send_email,created_at,active)
    VALUES($1,$2,$3,$4,$5,$6,strftime('%Y-%m-%dT%H:%M:%fZ','now'),TRUE) RETURNING *`,
   [cleanTitle,cleanContent,cleanPriority,req.user.id,req.user.name,bool(send_email)]
  );
  await audit(c,req.user,'announcement.create',r.rows[0].id,cleanTitle);
  return r.rows[0];
 });

 // Dispatch native push notification to phones even when app is closed
 const priorityPrefix = cleanPriority === 'urgent'
  ? 'تعميم عاجل · '
  : (cleanPriority === 'important' ? 'تعميم هام · ' : 'تعميم رسمي · ');
 const previewBody = cleanContent.length > 150
  ? `${cleanContent.slice(0, 147).trim()}… — اضغط لعرض الرسالة كاملة`
  : cleanContent;
 webpushService.sendPushToAll(db, {
  title: `${priorityPrefix}${cleanTitle}`,
  body: previewBody,
  fullBody: cleanContent,
  type: 'announcement',
  priority: cleanPriority,
  announcementId: inserted.id,
  senderName: req.user.name || 'الإدارة',
  createdAt: inserted.created_at || new Date().toISOString(),
  tag: `announcement-${inserted.id}`,
  url: `/asas?open_announcement=${inserted.id}`
 }).catch(err => console.warn('[WebPush] Error sending announcement push:', err.message));

 if(send_email){
  db.query('SELECT name, email FROM accounts WHERE active=TRUE AND email IS NOT NULL').then(async empRes=>{
   for(const emp of empRes.rows){
    if(emp.email){
     notifications.notifyAnnouncement(emp, inserted).catch(err=>console.error(`Failed to send announcement email to ${emp.email}:`, err.message));
    }
   }
  }).catch(()=>{});
 }

 respond(res,inserted);
}));

app.put('/api/admin/announcements/:id',admin,wrap(async(req,res)=>{
 const annId=id(req.params.id);
 const {title,content,priority='normal',send_email=false}=req.body;
 if(!title||!title.trim())error('VALIDATION','عنوان التعميم مطلوب');
 if(!content||!content.trim())error('VALIDATION','نص التعميم مطلوب');

 const cleanTitle=string(title,250);
 const cleanContent=string(content,5000);
 const cleanPriority=['normal','important','urgent'].includes(priority)?priority:'normal';

 const updated=await db.transaction(async c=>{
  const existing=(await c.query('SELECT * FROM announcements WHERE id=$1 AND active=TRUE',[annId])).rows[0];
  if(!existing)error('NOT_FOUND','التعميم غير موجود أو تم حذفه مسبقاً',404);

  const r=await c.query(
   `UPDATE announcements SET title=$1, content=$2, priority=$3, send_email=$4 WHERE id=$5 RETURNING *`,
   [cleanTitle,cleanContent,cleanPriority,bool(send_email),annId]
  );
  await audit(c,req.user,'announcement.update',annId,cleanTitle);
  return r.rows[0];
 });

 if(send_email){
  db.query('SELECT name, email FROM accounts WHERE active=TRUE AND email IS NOT NULL').then(async empRes=>{
   for(const emp of empRes.rows){
    if(emp.email){
     notifications.notifyAnnouncement(emp, updated).catch(err=>console.error(`Failed to send updated announcement email to ${emp.email}:`, err.message));
    }
   }
  }).catch(()=>{});
 }

 respond(res,updated);
}));

app.delete('/api/admin/announcements/:id',admin,wrap(async(req,res)=>{
 const annId=id(req.params.id);
 await db.transaction(async c=>{
  const existing=(await c.query('SELECT * FROM announcements WHERE id=$1',[annId])).rows[0];
  if(existing){
   await c.query('UPDATE announcements SET active=FALSE WHERE id=$1',[annId]);
   await audit(c,req.user,'announcement.delete',annId,existing.title);
  }
 });
 respond(res,{deleted:true,message:'تم حذف التعميم بنجاح'});
}));

const employee=(req,res,next)=>['employee','super_admin','hr_admin','branch_manager'].includes(req.user.role)?next():next(new AppError('FORBIDDEN','هذه العملية لحساب الموظف',403));
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const uuid=value=>{
 if(typeof value==='string'&&UUID_REGEX.test(value.trim()))return value.trim().toLowerCase();
 return require('node:crypto').randomUUID();
};
async function event(c,user,record,kind,body,details){
 await c.query('INSERT INTO attendance_events(record_id,employee_id,kind,captured_at,request_id,details) VALUES($1,$2,$3,$4,$5,$6)',[record?.id||null,user.id,kind,body.fix?.captured_at||null,body.request_id,JSON.stringify(details)]);
}

function resolveRecordStatus(r){
 if(!r||!r.id||r.state==='absent'||r.active_leave_id||r.state==='leave'){
  if(r?.active_leave_id||r?.state==='leave') return { status_key:'leave', status_label:'في إجازة رسمية', exit_reason_label:'إجازة معتمدة' };
  return { status_key:'absent', status_label:'لم يسجل اليوم (غائب)', exit_reason_label:'لم يحضر' };
 }
 const isInside = r.state === 'inside';
 const late = Number(r.late_minutes || 0);

 if(isInside){
  const status_key = late > 0 ? 'late_inside' : 'ontime_inside';
  const status_label = r.is_remote
    ? (late > 0 ? `حاضر عن بعد متأخر (${late} دقيقة)` : 'حاضر عن بعد في الموعد')
    : (late > 0 ? `حاضر متأخر (${late} دقيقة)` : 'حاضر في الموعد');
  const exit_reason_label = r.is_remote ? 'قيد الدوام (على رأس العمل - عن بعد)' : 'قيد الدوام (على رأس العمل)';
  return { status_key, status_label, exit_reason_label };
 }

 let earlyMinutes = 0;
 let overtimeMinutes = 0;
 if(r.shift_end && r.last_out){
  const diffMin = Math.round((new Date(r.last_out) - new Date(r.shift_end)) / 60000);
  if(diffMin < -10){
   earlyMinutes = Math.abs(diffMin);
  } else if(diffMin > 30){
   overtimeMinutes = diffMin;
  }
 }

 let status_key = 'ontime_outside';
 let status_label = 'انصراف مكتمل في الموعد';

 if(earlyMinutes > 0){
  status_key = 'early_exit';
  status_label = `انصراف مبكر (${earlyMinutes} د)`;
 } else if(overtimeMinutes > 0){
  status_key = 'overtime_exit';
  status_label = `انصراف مع إضافي (+${overtimeMinutes} د)`;
 } else if(late > 0){
  status_key = 'late_outside';
  status_label = 'تم الانصراف (مع تأخير)';
 }

 let exit_reason_label = 'انتهاء ساعات الدوام الرسمي في الموعد';
 const rawReason = String(r.exit_reason || '');
 if(rawReason.includes('عن بعد')){
  exit_reason_label = 'انصراف دوام عن بعد';
 } else if(rawReason.includes('إيقاف خدمة الموقع') || rawReason === 'gps_off'){
  exit_reason_label = 'إيقاف خدمة الموقع (GPS) بدون تصريح خروج';
 } else if(rawReason.includes('مغادرة') || rawReason === 'geofence'){
  exit_reason_label = 'مغادرة نطاق الموقع تلقائياً (GPS)';
 } else if(rawReason.includes('مجدولة') || rawReason === 'scheduled'){
  exit_reason_label = 'انتهاء فترة المناوبة المجدولة تلقائياً';
 } else if(rawReason.includes('مبكر') || earlyMinutes > 0){
  exit_reason_label = earlyMinutes > 0 ? `خروج مبكر قبل نهاية الدوام بـ ${earlyMinutes} دقيقة` : (rawReason || 'خروج مبكر');
 } else if(rawReason.includes('إضافي') || overtimeMinutes > 0){
  exit_reason_label = overtimeMinutes > 0 ? `انتهاء مناوبة عمل إضافي (+${overtimeMinutes} دقيقة)` : (rawReason || 'عمل إضافي');
 } else if(rawReason && !['manual', 'geofence', 'scheduled'].includes(rawReason)){
  exit_reason_label = rawReason;
 }

 return { status_key, status_label, exit_reason_label };
}
async function hasActiveExitPermit(client, employeeId, now = new Date()) {
 const todayAden = policy.localDay(now);
 const res = await client.query(
  `SELECT * FROM exit_permits
   WHERE employee_id = $1
     AND status = 'approved'
     AND (permit_date = $2 OR permit_date = 'permanent')
   ORDER BY id DESC LIMIT 1`,
  [employeeId, todayAden]
 );
 return res.rows[0] || null;
}
app.get('/api/attendance/active-qr',employee,wrap(async(req,res)=>{
 const branchId=Number(req.query.branch||req.user.branch_id||1);
 const branch=(await db.query('SELECT * FROM branches WHERE id=$1 AND active=TRUE',[branchId])).rows[0];
 if(!branch)error('NOT_FOUND','الموقع غير مفعل',404);
 const now=new Date();
 let targetAction=req.query.action==='exit'?'exit':(req.query.action==='enter'?'enter':null);
 if(!targetAction){
  const lastRecord=(await db.query("SELECT state FROM duty_records WHERE employee_id=$1 ORDER BY shift_start DESC LIMIT 1",[req.user.id])).rows[0];
  targetAction=(lastRecord&&lastRecord.state==='inside')?'exit':'enter';
 }
 const token=policy.issueQr(branch,process.env.QR_SECRET,now,targetAction);
 respond(res,{token,branch_id:branch.id,branch_name:branch.name,latitude:Number(branch.latitude),longitude:Number(branch.longitude),entry_radius:branch.entry_radius,action:targetAction});
}));
app.post('/api/attendance/action',employee,wrap(async(req,res)=>{
 const b=req.body;if(!['enter','exit','location','auto'].includes(b.action))error('VALIDATION','إجراء غير صالح');
 b.request_id=uuid(b.request_id);
 if(req.user.role==='employee'&&req.user.bound_device_id){
  const actionDev=b.device_id||req.headers['x-device-id'];
  if(actionDev&&actionDev!==req.user.bound_device_id){
   error('DEVICE_MISMATCH','لا يمكن تسجيل الحضور إلا من هاتفك المقترن بحسابك.',403);
  }
 }
 await closeScheduled();
 const result=await db.transaction(async c=>{
  // Serialize all employee actions, including initial check-in, to close race windows.
  await c.query('SELECT id FROM accounts WHERE id=$1',[req.user.id]);
  const replay=await c.query('SELECT id FROM attendance_events WHERE employee_id=$1 AND request_id=$2',[req.user.id,b.request_id]);
  if(replay.rows.length)return {duplicate:true};
  const now=new Date();
  let record=(await c.query("SELECT * FROM duty_records WHERE employee_id=$1 ORDER BY shift_start DESC LIMIT 1",[req.user.id])).rows[0];
   const isAuto = b.action === 'auto' || Boolean(b.is_auto);

  // Strict separation of QR enter vs exit actions
  const tokenData = policy.decodeQr(b.token);
  const qrAction = tokenData?.action; // 'enter' | 'exit' | undefined

  if (qrAction) {
   // Reject if employee attempts to EXIT using an ENTER QR
   if (b.action === 'exit' || (b.action === 'auto' && record && record.state === 'inside')) {
    if (qrAction === 'enter') {
     error('QR_ACTION_MISMATCH', 'عفواً، رمز QR هذا مخصص لتسجيل الدخول فقط، ولا يمكن استخدامه لتسجيل الانصراف والخروج. يرجى مسح رمز كود الانصراف (خروج).', 422);
    }
   }
   // Reject if employee attempts to ENTER using an EXIT QR
   if (b.action === 'enter' || (b.action === 'auto' && (!record || record.state !== 'inside'))) {
    if (qrAction === 'exit') {
     error('QR_ACTION_MISMATCH', 'عفواً، رمز QR هذا مخصص لتسجيل الانصراف والخروج فقط، ولا يمكن استخدامه لتسجيل الدخول. يرجى مسح رمز كود الحضور (دخول).', 422);
    }
   }
   // If action was 'auto', strictly bind it to the scanned QR's intended action
   if (b.action === 'auto') {
    b.action = qrAction;
   }
  } else {
   if (b.action === 'auto') {
    b.action = (record && record.state === 'inside') ? 'exit' : 'enter';
   }
  }

  const isRemote = Boolean(req.user.is_remote || b.token === 'remote_token');
  const branchId=record?.state==='inside'?record.branch_id:(req.user.branch_id||1);
  const branch=(await c.query('SELECT * FROM branches WHERE id=$1',[branchId])).rows[0];
  if(!branch)error('NO_BRANCH','لم يتم تعيين موقع لك');
  const location=policy.classifyFix(b.fix,branch,now);
  const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || req.ip || '').split(',')[0].trim().replace(/^::ffff:/, '');
  const clientSsid = b.wifi_ssid || req.headers['x-wifi-ssid'] || b.ssid;
  const clientBssid = b.wifi_bssid || req.headers['x-wifi-bssid'] || b.bssid;
  const netCheck = verifyBranchNetwork(branch, clientIp, clientSsid, clientBssid);

  if(b.action!=='location'){
   if(!isRemote){
    policy.verifyQr(b.token,branch,process.env.QR_SECRET,now,b.action);
    const dist=Math.round(location.distance);
    const maxAccuracy=Math.max(Number(branch.max_accuracy||200),250);

    if (branch.network_attendance_enabled) {
     if (branch.network_mode === 'network_only') {
      if (!netCheck.matched) {
       error('NETWORK_REQUIRED', `التحضير في هذا الموقع محدد بالاتصال بشبكة الفرع المعتمدة (${branch.wifi_ssid || branch.allowed_ips || 'شبكة الفرع'}). عنوان IP الحالي (${netCheck.clientIp}) غير معتمد.`, 422);
      }
      location.state = 'inside';
     } else if (branch.network_mode === 'network_and_gps') {
      if (!netCheck.matched) {
       error('NETWORK_REQUIRED', `التحضير في هذا الموقع يتطلب الاتصال بشبكة الفرع المعتمدة بالإضافة إلى مطابقة الموقع الجغرافي. عنوان IP الحالي (${netCheck.clientIp}) غير معتمد.`, 422);
      }
      if(b.fix && b.fix.accuracy>maxAccuracy){
       error('GPS_LOW_ACCURACY',`إشارة تحديد الموقع ضعيفة (الدقة: ${Math.round(b.fix.accuracy)} متر، والحد الأقصى للدقة المقبولة هو ${maxAccuracy} متر). يرجى تفعيل "الموقع الدقيق Precise Location" في الهاتف والاقتراب من نافذة والمحاولة مجدداً.`,422);
      }
      if(b.action==='enter'&&dist>Number(branch.entry_radius)){
       error('GPS_REJECTED',`أنت خارج نطاق الفرع (${dist} متر). النطاق المسموح للدخول: ${branch.entry_radius} متر.`,422);
      }
      location.state = 'inside';
     } else {
      // 'network_or_gps' (default):
      if (netCheck.matched) {
       location.state = 'inside';
      } else {
       if(b.fix && b.fix.accuracy>maxAccuracy){
        error('GPS_LOW_ACCURACY',`إشارة تحديد الموقع ضعيفة (الدقة: ${Math.round(b.fix.accuracy)} متر، والحد الأقصى للدقة المقبولة هو ${maxAccuracy} متر). يرجى تفعيل "الموقع الدقيق" أو الاتصال بشبكة واي فاي الفرع المعتمدة (${branch.wifi_ssid || 'شبكة الفرع'}).`,422);
       }
       if(b.action==='enter'&&dist>Number(branch.entry_radius)){
        error('GPS_REJECTED',`أنت خارج نطاق الفرع (${dist} متر). النطاق المسموح للدخول: ${branch.entry_radius} متر. يرجى التواجد في مقر الفرع أو الاتصال بشبكة واي فاي الفرع المعتمدة.`,422);
       }
       location.state = 'inside';
      }
     }
    } else {
     if(b.fix && b.fix.accuracy>maxAccuracy){
      error('GPS_LOW_ACCURACY',`إشارة تحديد الموقع ضعيفة (الدقة: ${Math.round(b.fix.accuracy)} متر، والحد الأقصى للدقة المقبولة هو ${maxAccuracy} متر). يرجى تفعيل "الموقع الدقيق Precise Location" في الهاتف والاقتراب من نافذة والمحاولة مجدداً.`,422);
     }
     if(b.action==='enter'&&dist>Number(branch.entry_radius)){
      error('GPS_REJECTED',`أنت خارج نطاق الفرع (${dist} متر). النطاق المسموح للدخول: ${branch.entry_radius} متر. يرجى التواجد في مقر الفرع أو تعديل إحداثيات الفرع في الإدارة لموقعك الحالي.`,422);
     }
     location.state = 'inside';
    }
   }
   location.state='inside';
  }
  if(b.action==='enter'){
   if(record?.state==='inside')return {already_inside:true,record,action:'enter',message:'أنت مسجل حضور بالفعل ومناوبتك مفتوحة'};
   let shiftId=req.user.shift_id;
   if(!shiftId){
    const def=(await c.query('SELECT id FROM shifts ORDER BY id ASC LIMIT 1')).rows[0];
    shiftId=def?.id;
   }
   const shift=(await c.query('SELECT * FROM shifts WHERE id=$1',[shiftId])).rows[0];
   if(!shift)error('NO_SHIFT','لم يتم تعيين دوام لك');
   const window=policy.shiftWindow(shift,now);
   record=(await c.query('SELECT * FROM duty_records WHERE employee_id=$1 AND shift_start=$2',[req.user.id,window.start])).rows[0];
   const returning=!!record;
   if(record?.state==='closed')error('SHIFT_CLOSED','تم إغلاق هذه المناوبة',409);
   if(record){
    const awayAdded = record.away_started ? Math.max(0, Math.floor((now - new Date(record.away_started)) / 1000)) : 0;
    record=(await c.query("UPDATE duty_records SET state='inside',away_seconds=away_seconds+$3,away_started=NULL,exit_candidate=NULL,last_seen=$1,gps_state='inside' WHERE id=$2 RETURNING *",[now,record.id,awayAdded])).rows[0];
   }else{
    const late=Math.max(0,Math.floor((now-window.start)/60000)-shift.grace_minutes);
    record=(await c.query("INSERT INTO duty_records(employee_id,branch_id,shift_id,shift_start,shift_end,first_in,state,close_policy,deduct_away,late_minutes,last_seen) VALUES($1,$2,$3,$4,$5,$6,'inside',$7,$8,$9,$6) RETURNING *",[req.user.id,branch.id,shift.id,window.start,window.end,now,shift.close_policy,shift.deduct_away,late])).rows[0];
   }
   await event(c,req.user,record,returning?'return':'enter',b,{location,fix:b.fix,branch_snapshot:branch,is_auto:isAuto,biometric:b.biometric,network_check:netCheck});
   if(!returning&&req.user.email){
    const timeStr=new Date(now).toLocaleTimeString('ar-YE',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Aden'});
    notifications.notifyCheckIn(req.user,branch.name,timeStr).catch(err=>console.error('[Notification Error] Check-in email failed:',err.message));
   }
   const resolved = resolveRecordStatus(record);
   const netSuffix = (!isRemote && branch.network_attendance_enabled && netCheck.matched) ? ' (توثيق شبكة الفرع 📶)' : '';
   const enterMsg = isRemote
     ? 'تم تسجيل حضورك بنجاح (العمل عن بعد 🌐)'
     : (record.late_minutes > 0
       ? `تم تسجيل حضورك بنجاح (تأخير ${record.late_minutes} دقيقة عن بداية الدوام)${netSuffix}`
       : (returning ? (isAuto ? `تم تسجيل عودتك تلقائياً${netSuffix}` : `تم تسجيل عودتك${netSuffix}`) : (isAuto ? `تم تسجيل حضورك تلقائياً بحسب حالتك${netSuffix}` : `تم تسجيل حضورك${netSuffix}`)));
   return {record:{...record,...resolved},action:'enter',automatic:isAuto,message:enterMsg,status_label:resolved.status_label,exit_reason_label:resolved.exit_reason_label};
  }
  let automatic=false,candidate=null;
  if(b.action==='location'){
   if(isRemote){
    if(record && record.state==='inside'){
     await c.query("UPDATE duty_records SET last_seen=$1, gps_state='inside' WHERE id=$2",[now,record.id]);
    }
    return {
      action:'location',
      duty_state:record?.state||'outside',
      state:'inside',
      inside_geofence:true,
      distance:null,
      accuracy:Math.round(b.fix?.accuracy||0),
      branch:{id:branch.id,name:branch.name,latitude:branch.latitude,longitude:branch.longitude,entry_radius:branch.entry_radius,exit_radius:branch.exit_radius},
      branch_radius:{entry:branch.entry_radius,exit:branch.exit_radius},
      message:'دوام عن بعد نشط'
    };
   }
   const dist=Math.round(location.distance);
   const maxAcc=Math.max(Number(branch.max_accuracy||200),250);
   const entryRadius=Number(branch.entry_radius||120);
   const exitRadius=Number(branch.exit_radius||180);
   const effectiveRadius=record?.state==='inside'?exitRadius:entryRadius;
   const isInsidePerimeter=dist<=effectiveRadius||location.state==='inside';
   const insideEntry=(dist<=entryRadius&&(b.fix.accuracy<=maxAcc||dist<=80))||location.state==='inside';
   const currentGpsState=isInsidePerimeter?'inside':(dist>exitRadius?'outside':'uncertain');

   // Geofence check while NOT clocked in (instant response for automatic check-in & device scanner)
   if(!record||record.state!=='inside'){
    return {
      action:'location',
      duty_state:record?.state||'outside',
      state:insideEntry?'inside':'outside',
      inside_geofence:insideEntry,
      distance:dist,
      accuracy:Math.round(b.fix.accuracy),
      branch:{id:branch.id,name:branch.name,latitude:branch.latitude,longitude:branch.longitude,entry_radius:entryRadius,exit_radius:exitRadius},
      branch_radius:{entry:entryRadius,exit:exitRadius},
      message:insideEntry?'أنت داخل نطاق مقر العمل (جاهز لتسجيل الحضور التلقائي)':`أنت خارج نطاق الفرع (المسافة: ${dist} م)`
    };
   }

   // Geofence monitoring while on duty (Automatic Exit Candidate)
   location.state=currentGpsState==='inside'?'inside':(dist>exitRadius?'outside':(location.state||'inside'));
   candidate=policy.advanceExit(record.exit_candidate,location,b.fix,branch,now);

   // Accelerate exit when outside perimeter:
   if(dist>exitRadius||location.state==='outside'){
    if(dist>=exitRadius*1.2||candidate?.count>=2||(candidate?.since&&(now-Date.parse(candidate.since))>=8000)){
     automatic=true;
    }else{
     automatic=candidate.exit;
    }
   }else{
    automatic=false;
   }

   if(candidate.ignored&&!automatic){
    return {
      ignored:true,
      distance:dist,
      state:isInsidePerimeter?'inside':location.state,
      inside_geofence:isInsidePerimeter,
      pending_exit:record.exit_candidate?.count||0,
      branch_radius:{entry:entryRadius,exit:exitRadius}
    };
   }

   await c.query('UPDATE duty_records SET exit_candidate=$1,last_seen=$2,gps_state=$3 WHERE id=$4',[JSON.stringify(candidate),now,location.state,record.id]);
  }
  if(b.action!=='location'&&(!record||record.state!=='inside')){
   if(b.action==='exit'){
    const resolved = resolveRecordStatus(record);
    return {already_outside:true,record:{...(record||{}),...resolved},action:'exit',message:'أنت مسجل خروج بالفعل ومناوبتك مغلقة',status_label:resolved.status_label,exit_reason_label:resolved.exit_reason_label};
   }
   error('NOT_INSIDE','لا يوجد حضور مفتوح لتسجيل الخروج منه. يرجى تسجيل الدخول أولاً.',409);
  }
  if(b.action==='exit'||automatic){
   let reason = isRemote ? 'انصراف العمل عن بعد' : (automatic ? 'مغادرة نطاق الموقع تلقائياً (GPS)' : 'انتهاء ساعات الدوام الرسمي في الموعد');
   let earlyMins = 0;
   if(record.shift_end){
    const shiftEnd = new Date(record.shift_end);
    const diffMin = Math.round((now - shiftEnd) / 60000);
    if(diffMin < -10){
     earlyMins = Math.abs(diffMin);
     if(!automatic) reason = `خروج مبكر قبل نهاية الدوام بـ ${earlyMins} دقيقة`;
    } else if(diffMin > 30){
     if(!automatic) reason = `انتهاء عمل إضافي (+${diffMin} دقيقة)`;
    } else {
     if(!automatic) reason = 'انتهاء ساعات الدوام الرسمي في الموعد';
    }
   }
   const enforceDeductAway = !isRemote && !(await hasActiveExitPermit(c, req.user.id, now));
   record=(await c.query("UPDATE duty_records SET state='outside',last_out=$1,away_started=$1,exit_reason=$2,exit_candidate=NULL,last_seen=$1,gps_state=$3,deduct_away=CASE WHEN $5=1 THEN 1 ELSE deduct_away END WHERE id=$4 RETURNING *",[now,reason,location.state,record.id,enforceDeductAway?1:0])).rows[0];
   await event(c,req.user,record,automatic?'auto_exit':'exit',b,{location,fix:b.fix,branch_snapshot:branch,is_auto:isAuto,exit_reason:reason,biometric:b.biometric});
   if(req.user.email){
    const timeStr=new Date(now).toLocaleTimeString('ar-YE',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Aden'});
    const workingMinutes=countedMinutes(record);
    notifications.notifyCheckOut(req.user,branch.name,timeStr,workingMinutes).catch(err=>console.error('[Notification Error] Check-out email failed:',err.message));
   }
   const resolved = resolveRecordStatus(record);
   const exitMsg = isRemote
     ? 'تم تسجيل انصرافك عن بعد بنجاح'
     : (automatic
       ? 'تم تسجيل خروجك التلقائي بنجاح لمغادرتك نطاق الفرع'
       : (earlyMins > 0 ? `تم تسجيل انصرافك بنجاح (${reason})` : (isAuto ? 'تم تسجيل انصرافك تلقائياً بنهاية دوامك' : 'تم تسجيل انصرافك بنجاح')));
   return {
     record:{...record,...resolved},
     action:'exit',
     automatic:automatic||isAuto,
     message:exitMsg,
     status_label:resolved.status_label,
     exit_reason_label:resolved.exit_reason_label
   };
  }
  if(record.gps_state!==location.state||(!record.exit_candidate&&candidate?.count===1)){
   await event(c,req.user,record,'location',b,{location,accuracy:b.fix.accuracy,revision:branch.location_revision});
  }
  const remainingSec=candidate?.since?Math.max(0,Math.ceil((Number(branch.exit_delay_seconds)*1000-(now-Date.parse(candidate.since)))/1000)):0;
  const entryRadius=Number(branch.entry_radius||120);
  const exitRadius=Number(branch.exit_radius||180);
  const isInsidePerimeter=Math.round(location.distance)<=exitRadius||location.state==='inside';
  return {
    record:{...record,gps_state:location.state,last_seen:now},
    pending_exit:candidate?.count||0,
    required_samples:Number(branch.exit_samples||2),
    remaining_seconds:remainingSec,
    distance:Math.round(location.distance),
    state:isInsidePerimeter?'inside':(Math.round(location.distance)>exitRadius?'outside':'uncertain'),
    inside_geofence:isInsidePerimeter,
    branch:{id:branch.id,name:branch.name,latitude:branch.latitude,longitude:branch.longitude,entry_radius:entryRadius,exit_radius:exitRadius},
    branch_radius:{entry:entryRadius,exit:exitRadius}
  };
 });respond(res,result);
}));
app.get('/api/attendance/me',employee,wrap(async(req,res)=>{
 await closeScheduled();
 const records=(await db.query('SELECT r.*, s.start_time, s.end_time, s.grace_minutes FROM duty_records r LEFT JOIN shifts s ON s.id=r.shift_id WHERE r.employee_id=$1 ORDER BY r.shift_start DESC LIMIT 31',[req.user.id])).rows;
 const shift=(await db.query('SELECT * FROM shifts WHERE id=$1',[req.user.shift_id])).rows[0]||null;
 const todayRecord = records.find(r => {
   try {
     const recDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Aden' }).format(new Date(r.shift_start));
     const nowDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Aden' }).format(new Date());
     return recDate === nowDate;
   } catch { return false; }
 }) || null;
 const isInside = todayRecord && todayRecord.state === 'inside';
 const autoInfo = todayRecord ? resolveRecordStatus(todayRecord) : null;
 const isRemote = Boolean(req.user.is_remote);
 const automatic_status = {
   is_inside: Boolean(isInside),
   suggested_action: isInside ? 'exit' : 'enter',
   status_label: isInside 
     ? (isRemote
         ? (todayRecord?.late_minutes > 0 ? `حاضر بالعمل عن بعد (تأخير ${todayRecord.late_minutes} دقيقة)` : 'على رأس العمل (دوام عن بعد)')
         : (todayRecord?.late_minutes > 0 ? `حاضر داخل موقع العمل (تأخير ${todayRecord.late_minutes} دقيقة)` : 'حاضر داخل موقع العمل (في الموعد)')) 
     : (todayRecord?.last_out 
         ? (autoInfo?.status_label || (isRemote ? 'تم تسجيل الانصراف عن بعد' : 'تم تسجيل الانصراف')) 
         : (isRemote ? 'جاهز لتسجيل الحضور عن بعد' : 'خارج موقع العمل (جاهز لتسجيل الحضور)')),
   next_action_label: isInside ? (isRemote ? 'تسجيل الانصراف (عن بعد)' : 'تسجيل الانصراف') : (isRemote ? 'تسجيل الحضور (عن بعد)' : 'تسجيل الحضور'),
   exit_reason_label: autoInfo?.exit_reason_label || (isInside ? (isRemote ? 'على رأس العمل (عن بعد)' : 'قيد الدوام (على رأس العمل)') : '—')
 };
 const branchId = isInside ? todayRecord.branch_id : (req.user.branch_id || 1);
 const branch = (await db.query('SELECT id, name, latitude, longitude, entry_radius, exit_radius, max_accuracy FROM branches WHERE id=$1', [branchId])).rows[0] || null;
 const enhancedRecords = records.map(r => {
   const res = resolveRecordStatus(r);
   return { ...r, ...res, counted_minutes: countedMinutes(r) };
 });

 const latestReminder = (await db.query(`
   SELECT id, captured_at, details FROM attendance_events
   WHERE (employee_id = $1 OR employee_id IS NULL)
     AND kind = 'duty_reminder'
     AND datetime(captured_at) >= datetime('now', '-2 hours')
   ORDER BY id DESC LIMIT 1
 `, [req.user.id])).rows[0];

 let dutyReminderAlert = null;
 if (latestReminder) {
   const alreadyAnswered = (await db.query(`
     SELECT id FROM attendance_events
     WHERE employee_id = $1
       AND kind IN ('presence_confirmed', 'inquiry_response')
       AND datetime(captured_at) >= datetime($2)
     LIMIT 1
   `, [req.user.id, latestReminder.captured_at])).rows[0];

   if (!alreadyAnswered) {
     try {
       const parsedDetails = typeof latestReminder.details === 'object' && latestReminder.details !== null
         ? latestReminder.details
         : JSON.parse(latestReminder.details || '{}');
       dutyReminderAlert = {
         id: latestReminder.id,
         captured_at: latestReminder.captured_at,
         ...parsedDetails
       };
     } catch (_) {
       dutyReminderAlert = { id: latestReminder.id, captured_at: latestReminder.captured_at };
     }
   }
 }

 const activeExitPermit = await hasActiveExitPermit(db, req.user.id);
 respond(res,{records:enhancedRecords,shift,branch,account:safeAccount(req.user),automatic_status,duty_reminder_alert:dutyReminderAlert,active_exit_permit:activeExitPermit});
}));

// Auto-checkout when GPS is turned off unless employee has an admin-approved exit permit
app.post('/api/attendance/gps-off', employee, wrap(async (req, res) => {
 const now = new Date();
 const reasonCode = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 80) : 'gps_off';
 if (req.user.is_remote) {
  return respond(res, { permitted: true, is_remote: true, state: 'inside', message: 'دوام عن بعد نشط' });
 }
 const result = await db.transaction(async c => {
  const permit = await hasActiveExitPermit(c, req.user.id, now);
  if (permit) {
   return {
    permitted: true,
    auto_exit: false,
    permit,
    state: 'inside',
    message: 'تم رصد إيقاف الـ GPS، ولكن لديك تصريح خروج معتمد من الإدارة.'
   };
  }

  let record = (await c.query(
   "SELECT r.*, s.start_time, s.end_time, s.grace_minutes FROM duty_records r LEFT JOIN shifts s ON s.id=r.shift_id WHERE r.employee_id=$1 AND r.state='inside' ORDER BY r.shift_start DESC LIMIT 1",
   [req.user.id]
  )).rows[0];

  if (!record) {
   return {
    permitted: false,
    auto_exit: false,
    already_outside: true,
    action: 'exit',
    message: 'لا يوجد حضور مفتوح حالياً.'
   };
  }

  const branch = (await c.query('SELECT * FROM branches WHERE id=$1', [record.branch_id || req.user.branch_id || 1])).rows[0] || { id: 1, name: 'الفرع الرئيسي' };
  const exitReason = 'إيقاف خدمة الموقع (GPS) بدون تصريح خروج';
  record = (await c.query(
   "UPDATE duty_records SET state='outside', last_out=$1, away_started=$1, exit_reason=$2, exit_candidate=NULL, last_seen=$1, gps_state='gps_off', deduct_away=1 WHERE id=$3 RETURNING *",
   [now, exitReason, record.id]
  )).rows[0];

  await c.query(
   "INSERT INTO attendance_events(record_id, employee_id, kind, details) VALUES($1, $2, 'gps_off_exit', $3)",
   [record.id, req.user.id, JSON.stringify({ reason_code: reasonCode, exit_reason: exitReason, triggered_at: now.toISOString() })]
  );

  if (req.user.email) {
   const timeStr = now.toLocaleTimeString('ar-YE', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Aden' });
   notifications.notifyCheckOut(req.user, branch.name, timeStr, countedMinutes(record)).catch(() => {});
  }

  webpushService.sendPushToAccount(db, req.user.id, {
   title: 'تم تسجيل خروجك التلقائي · أساس',
   body: 'تم تسجيل انصرافك تلقائياً بسبب إيقاف خدمة الموقع (GPS) دون تصريح خروج معتمد.',
   fullBody: 'تم رصد إيقاف خدمة الموقع (GPS) أثناء الدوام دون وجود تصريح خروج معتمد من الإدارة، ولذلك تم تسجيل انصرافك تلقائياً.',
   type: 'gps_off_exit',
   priority: 'urgent',
   senderName: 'نظام الحضور التلقائي',
   createdAt: now.toISOString(),
   tag: `gps-off-exit-${record.id}`,
   url: '/asas'
  }).catch(() => {});

  const resolved = resolveRecordStatus(record);
  return {
   permitted: false,
   auto_exit: true,
   action: 'exit',
   record: { ...record, ...resolved },
   status_label: resolved.status_label,
   exit_reason_label: resolved.exit_reason_label,
   message: 'تم تسجيل خروجك تلقائياً بسبب إيقاف خدمة الموقع (GPS) دون تصريح خروج معتمد من الإدارة.'
  };
 });
 respond(res, result);
}));
// Offline evidence is never promoted directly to approved attendance.
app.post('/api/attendance/offline',employee,wrap(async(req,res)=>{
 uuid(req.body.request_id);const detail=req.body.evidence;
 if(!detail||typeof detail!=='object'||JSON.stringify(detail).length>8000)error('VALIDATION','حجم الدليل غير صالح');
 await db.query("INSERT INTO attendance_events(employee_id,kind,request_id,details) VALUES($1,'offline_pending_review',$2,$3) ON CONFLICT(employee_id,request_id) DO NOTHING",[req.user.id,req.body.request_id,JSON.stringify(detail)]);
 respond(res,{pending_review:true});
}));
app.post('/api/attendance/heartbeat',employee,wrap(async(req,res)=>{
 const now = new Date();
 const responseType = req.body?.response; // 'will_attend', 'cannot_attend', 'acknowledged'
 const customReason = req.body?.note || req.body?.reason || '';
 const alertId = req.body?.alert_id;

 const result = await db.transaction(async c => {
  const record = (await c.query("SELECT * FROM duty_records WHERE employee_id=$1 AND state='inside' ORDER BY shift_start DESC LIMIT 1",[req.user.id])).rows[0];
  
  if (responseType === 'will_attend' || responseType === 'cannot_attend') {
   await c.query("INSERT INTO attendance_events(record_id, employee_id, kind, captured_at, details) VALUES($1, $2, 'inquiry_response', $3, $4)", [
    record?.id || null,
    req.user.id,
    now.toISOString(),
    JSON.stringify({
     source: 'employee_attendance_inquiry_reply',
     response: responseType,
     status_text: responseType === 'will_attend' ? 'سيداوم اليوم' : 'معتذر عن الدوام',
     note: customReason,
     alert_id: alertId || null,
     answered_at: now.toISOString()
    })
   ]);
   const replyMsg = responseType === 'will_attend'
    ? 'تم توثيق تأكيدك بالحضور اليوم بنجاح للإدارة'
    : 'تم توثيق اعتذارك عن الحضور اليوم وإشعار الإدارة';
   return { active: Boolean(record), confirmed: true, inquiry_answered: true, message: replyMsg, confirmed_at: now.toISOString() };
  }

  if (!record) {
   return { active: false, message: 'لا توجد مناوبة نشطة حالياً لتأكيدها' };
  }
  await c.query("UPDATE duty_records SET last_seen=$1, gps_state='inside' WHERE id=$2", [now, record.id]);
  await c.query("INSERT INTO attendance_events(record_id, employee_id, kind, captured_at, details) VALUES($1, $2, 'presence_confirmed', $3, $4)", [
   record.id,
   req.user.id,
   now.toISOString(),
   JSON.stringify({ source: 'duty_reminder_heartbeat', confirmed_at: now.toISOString(), reminder_type: req.body?.reminder_type || 'two_hour_interval' })
  ]);
  return { active: true, confirmed: true, message: 'تم تأكيد استمرار حضورك بنجاح', confirmed_at: now.toISOString() };
 });
 respond(res, result);
}));

app.get('/api/admin/inquiry-responses',admin,wrap(async(req,res)=>{
 const broad=['super_admin','hr_admin'].includes(req.user.role);
 const today = policy.localDay();
 const rows = (await db.query(`
   SELECT e.id, e.employee_id, e.captured_at, e.details, a.name, a.identifier, b.name as branch_name
   FROM attendance_events e
   JOIN accounts a ON a.id = e.employee_id
   LEFT JOIN branches b ON b.id = a.branch_id
   WHERE e.kind = 'inquiry_response'
     AND date(e.captured_at, '+3 hours') = $1
     AND ($2=1 OR a.branch_id=$3)
   ORDER BY e.id DESC LIMIT 50
 `, [today, broad, req.user.branch_id])).rows;
 const mapped = rows.map(r => {
   const d = typeof r.details === 'object' && r.details !== null ? r.details : {};
   return { id: r.id, employee_id: r.employee_id, name: r.name, identifier: r.identifier, branch: r.branch_name, captured_at: r.captured_at, ...d };
 });
 respond(res, mapped);
}));

async function recordsFor(user,from,to){
 const broad=['super_admin','hr_admin'].includes(user.role);
 if(from === to){
  return (await db.query(`
    SELECT 
      a.id AS employee_id,
      a.name,
      a.identifier,
      a.is_remote,
      COALESCE(b.id, a.branch_id) AS branch_id,
      COALESCE(b.name, 'الفرع الرئيسي') AS branch_name,
      COALESCE(s.id, a.shift_id) AS shift_id,
      COALESCE(s.name, 'الدوام الافتراضي') AS shift_name,
      s.start_time,
      s.end_time,
      s.grace_minutes,
      r.id,
      COALESCE(r.shift_start, ($3 || 'T' || COALESCE(s.start_time, '08:00:00') || '+03:00')) AS shift_start,
      r.first_in,
      r.last_out,
      CASE 
        WHEN r.state IS NOT NULL THEN r.state
        WHEN lr.id IS NOT NULL THEN 'leave'
        ELSE 'absent'
      END AS state,
      r.exit_reason,
      r.close_policy,
      r.deduct_away,
      r.away_seconds,
      r.late_minutes,
      lr.id AS active_leave_id
    FROM accounts a
    LEFT JOIN branches b ON b.id = a.branch_id
    LEFT JOIN shifts s ON s.id = a.shift_id
    LEFT JOIN duty_records r ON r.id = (
      SELECT d.id
      FROM duty_records d
      WHERE d.employee_id = a.id AND date(d.shift_start, '+3 hours') = $3
      ORDER BY d.shift_start DESC LIMIT 1
    )
    LEFT JOIN leave_requests lr ON lr.id = (
      SELECT l.id
      FROM leave_requests l
      WHERE l.employee_id = a.id AND l.status = 'approved' AND $3 BETWEEN substr(l.from_date, 1, 10) AND substr(l.to_date, 1, 10)
      LIMIT 1
    )
    WHERE a.role = 'employee' AND a.active = TRUE AND ($1=1 OR a.branch_id = $2)
    ORDER BY 
      CASE 
        WHEN r.state = 'inside' THEN 1
        WHEN r.state = 'outside' THEN 2
        WHEN lr.id IS NOT NULL THEN 3
        ELSE 4
      END,
      a.name ASC
  `, [broad, user.branch_id, from])).rows;
 }

 return (await db.query(`
   SELECT 
     r.*,
     a.name,
     a.identifier,
     a.is_remote,
     COALESCE(b.name, 'الفرع الرئيسي') AS branch_name,
     COALESCE(s.name, 'الدوام الافتراضي') AS shift_name,
     s.start_time,
     s.end_time,
     s.grace_minutes
   FROM duty_records r
   JOIN accounts a ON a.id = r.employee_id
   LEFT JOIN branches b ON b.id = r.branch_id
   LEFT JOIN shifts s ON s.id = r.shift_id
   WHERE a.active = TRUE AND ($1=1 OR r.branch_id = $2)
     AND date(r.shift_start, '+3 hours') BETWEEN $3 AND $4
   ORDER BY r.shift_start DESC LIMIT 5000
 `, [broad, user.branch_id, from, to])).rows;
}
function dateRange(req){const today=policy.localDay();const from=req.query.from||today,to=req.query.to||today;for(const d of [from,to])if(!/^\d{4}-\d{2}-\d{2}$/.test(d)||!Number.isFinite(Date.parse(d)))error('DATE','تاريخ غير صالح');if(from>to||Date.parse(to)-Date.parse(from)>366*86400000)error('DATE','الفترة لا تتجاوز سنة');return [from,to];}
function countedMinutes(r){if(!r||r.state==='inside'||r.state==='absent'||!r.last_out)return null;return Math.max(0,Math.floor((new Date(r.last_out)-new Date(r.first_in))/60000)-(r.deduct_away?Math.floor(r.away_seconds/60):0));}

app.get('/api/admin/reports/summary',admin,wrap(async(req,res)=>{
 const [from,to]=dateRange(req);
 const data=await reportService.getCollectiveReport(req.user,from,to,req.query.branch_id,req.query.search);
 respond(res,data);
}));

app.get('/api/admin/reports/employee/:id',admin,wrap(async(req,res)=>{
 const [from,to]=dateRange(req);
 const empId=id(req.params.id);
 const data=await reportService.getEmployeeDossier(req.user,empId,from,to);
 respond(res,data);
}));

app.get('/api/admin/records',admin,wrap(async(req,res)=>{
 const [from,to]=dateRange(req);
 if(req.query.employee_id){
  const dossier=await reportService.getEmployeeDossier(req.user,id(req.query.employee_id),from,to);
  return respond(res,dossier);
 }
 if(req.query.view==='summary'){
  const summary=await reportService.getCollectiveReport(req.user,from,to,req.query.branch_id,req.query.search);
  return respond(res,summary);
 }
 const rows=await recordsFor(req.user,from,to);
 respond(res,rows.map(r=>({
  ...r,
  counted_minutes:countedMinutes(r),
  ...resolveRecordStatus(r)
 })));
}));
app.post('/api/admin/records',admin,allow('attendance.edit'),wrap(async(req,res)=>{
 const b=req.body,reason=string(b.reason||'تسجيل حضور يدوي من لوحة التحكم',500);
 const employeeId=id(b.employee_id);
 const firstIn=b.first_in?new Date(b.first_in):new Date();
 const lastOut=b.last_out?new Date(b.last_out):null;
 const state=b.state||(lastOut?'outside':'inside');
 respond(res,await db.transaction(async c=>{
  const emp=(await c.query('SELECT * FROM accounts WHERE id=$1',[employeeId])).rows[0];
  if(!emp)error('NOT_FOUND','الموظف غير موجود',404);
  scope(req.user,emp.branch_id);
  const shiftStart = new Date(firstIn);
  const shiftEnd = new Date(shiftStart.getTime() + 8 * 3600000);
  const r = await c.query(
   `INSERT INTO duty_records(employee_id,branch_id,shift_id,shift_start,shift_end,first_in,last_out,state,exit_reason,close_policy,deduct_away)
    VALUES($1,$2,$3,$4,$8,$5,$6,$7,'manual','manual',0)
    RETURNING *`,
   [emp.id, emp.branch_id, emp.shift_id, shiftStart, firstIn, lastOut, state, shiftEnd]
  );
  await audit(c,req.user,'record.create_manual',r.rows[0].id,reason,{employee_id:emp.id,first_in:firstIn,last_out:lastOut});
  return r.rows[0];
 }));
}));
app.patch('/api/admin/records/:id',admin,allow('attendance.edit'),wrap(async(req,res)=>{
 const recordId=id(req.params.id),b=req.body,reason=string(b.reason,500);
 respond(res,await db.transaction(async c=>{
  const old=(await c.query('SELECT * FROM duty_records WHERE id=$1',[recordId])).rows[0];
  if(!old)error('NOT_FOUND','سجل الحضور غير موجود',404);
  scope(req.user,old.branch_id);
  const firstIn=b.first_in===undefined?(old.first_in?new Date(old.first_in):null):(b.first_in?new Date(b.first_in):null);
  const lastOut=b.last_out===undefined?(old.last_out?new Date(old.last_out):null):(b.last_out?new Date(b.last_out):null);
  if(!firstIn||isNaN(firstIn.getTime()))error('VALIDATION','وقت الدخول غير صالح');
  if(lastOut&&isNaN(lastOut.getTime()))error('VALIDATION','وقت الخروج غير صالح');
  if(lastOut&&lastOut<firstIn)error('VALIDATION','وقت الخروج يجب أن يكون بعد وقت الدخول');
  const state=b.state===undefined?old.state:b.state;
  if(!['inside','outside','closed'].includes(state))error('VALIDATION','حالة الحضور غير صالحة');
  if(state==='inside'){
   const other=(await c.query("SELECT id FROM duty_records WHERE employee_id=$1 AND state='inside' AND id<>$2",[old.employee_id,recordId])).rows;
   if(other.length)error('CONFLICT','الموظف لديه سجل حضور مفتوح آخر',409);
  }
  const exitReason=b.exit_reason===undefined?old.exit_reason:(b.exit_reason?string(b.exit_reason,50):null);
  const deductAway=b.deduct_away===undefined?old.deduct_away:bool(b.deduct_away);
  const r=await c.query("UPDATE duty_records SET first_in=$1,last_out=$2,state=$3,exit_reason=$4,deduct_away=$5 WHERE id=$6 RETURNING *",[firstIn,lastOut,state,exitReason,deductAway,recordId]);
  const updated=r.rows[0];
  await audit(c,req.user,'attendance.edit',recordId,reason,{before:old,after:updated});
  return {...updated,counted_minutes:countedMinutes(updated)};
 }));
}));
app.get('/api/admin/settings',admin,wrap(async(req,res)=>{
 const settingsRows = (await db.query('SELECT key, value FROM system_settings')).rows;
 const settingsMap = {};
 for(const row of settingsRows) settingsMap[row.key] = row.value;

 const assistantGlobals = await assistantService.loadGlobalAssistantSettings();
 const assistantProvider = assistantService.resolveLlmProvider(assistantGlobals);

 const dbTest=await db.query("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') as now");
 respond(res,{
  company_name: settingsMap.company_name || 'شركة أساس الذكاء الاصطناعي (AI-ASAAS)',
  timezone: settingsMap.timezone || 'Asia/Aden',
  max_gps_accuracy: Number(settingsMap.max_gps_accuracy || 250),
  email_notifications: settingsMap.email_notifications === 'true',
  duty_reminder_enabled: settingsMap.duty_reminder_enabled !== 'false',
  duty_reminder_interval_hours: Number(settingsMap.duty_reminder_interval_hours || 2),
  absent_reminder_enabled: settingsMap.absent_reminder_enabled !== 'false',
  absent_reminder_delay_minutes: Number(settingsMap.absent_reminder_delay_minutes || 30),
  support_contact: settingsMap.support_contact || '+967 770000000',
  assistant_enabled: assistantGlobals.enabled,
  assistant_daily_quota_employee: assistantGlobals.dailyQuotaEmployee,
  assistant_daily_quota_admin: assistantGlobals.dailyQuotaAdmin,
  assistant_strict_topic: assistantGlobals.strictTopic,
  assistant_max_chars: assistantGlobals.maxChars,
  assistant_api_url: settingsMap.assistant_api_url || 'https://api.llm7.io/v1/chat/completions',
  assistant_model: settingsMap.assistant_model || 'mistral-Nemo-Instruct-2407',
  assistant_provider_name: assistantProvider.name,
  server_time:new Date().toISOString(),
  db_time:dbTest.rows[0]?.now,
  node_version:process.version,
  environment:process.env.NODE_ENV||'development',
  host:process.env.HOST||'127.0.0.1',
  port:Number(process.env.PORT||5000),
  web_origin:origin(),
  qr_secret_configured:Boolean(process.env.QR_SECRET&&process.env.QR_SECRET.length>=32&&!process.env.QR_SECRET.startsWith('REPLACE_'))
 });
}));

app.put('/api/admin/settings',admin,allow('locations.write'),wrap(async(req,res)=>{
 const {
  company_name,
  timezone,
  max_gps_accuracy,
  email_notifications,
  duty_reminder_enabled,
  duty_reminder_interval_hours,
  absent_reminder_enabled,
  absent_reminder_delay_minutes,
  support_contact,
  assistant_enabled,
  assistant_daily_quota_employee,
  assistant_daily_quota_admin,
  assistant_strict_topic,
  assistant_max_chars,
  assistant_api_url,
  assistant_model
 } = req.body;
 const upsertSetting = async (c, key, val) => c.query(
  `INSERT INTO system_settings(key, value, updated_at) VALUES($1, $2, strftime('%Y-%m-%dT%H:%M:%fZ','now')) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
  [key, String(val)]
 );
 await db.transaction(async c => {
  if(company_name !== undefined) await upsertSetting(c, 'company_name', string(company_name, 200));
  if(timezone !== undefined) await upsertSetting(c, 'timezone', string(timezone, 100));
  if(max_gps_accuracy !== undefined) await upsertSetting(c, 'max_gps_accuracy', integer(max_gps_accuracy, 10, 1000));
  if(email_notifications !== undefined) await upsertSetting(c, 'email_notifications', email_notifications ? 'true' : 'false');
  if(duty_reminder_enabled !== undefined) await upsertSetting(c, 'duty_reminder_enabled', duty_reminder_enabled ? 'true' : 'false');
  if(duty_reminder_interval_hours !== undefined) await upsertSetting(c, 'duty_reminder_interval_hours', integer(Number(duty_reminder_interval_hours), 1, 12));
  if(absent_reminder_enabled !== undefined) await upsertSetting(c, 'absent_reminder_enabled', absent_reminder_enabled ? 'true' : 'false');
  if(absent_reminder_delay_minutes !== undefined) await upsertSetting(c, 'absent_reminder_delay_minutes', integer(Number(absent_reminder_delay_minutes), 10, 180));
  if(support_contact !== undefined) await upsertSetting(c, 'support_contact', string(support_contact, 100));
  if(assistant_enabled !== undefined) await upsertSetting(c, 'assistant_enabled', assistant_enabled ? 'true' : 'false');
  if(assistant_daily_quota_employee !== undefined) await upsertSetting(c, 'assistant_daily_quota_employee', integer(Number(assistant_daily_quota_employee), 1, 500));
  if(assistant_daily_quota_admin !== undefined) await upsertSetting(c, 'assistant_daily_quota_admin', integer(Number(assistant_daily_quota_admin), 1, 2000));
  if(assistant_strict_topic !== undefined) await upsertSetting(c, 'assistant_strict_topic', assistant_strict_topic ? 'true' : 'false');
  if(assistant_max_chars !== undefined) await upsertSetting(c, 'assistant_max_chars', integer(Number(assistant_max_chars), 50, 2000));
  if(assistant_api_url !== undefined) {
   const cleanUrl = String(assistant_api_url || '').trim();
   if (cleanUrl && !assistantService.isSafeLlmUrl(cleanUrl)) {
    error('VALIDATION', 'رابط مزود الذكاء الاصطناعي غير صالح أو غير مسموح به أمنياً', 400);
   }
   await upsertSetting(c, 'assistant_api_url', cleanUrl.slice(0, 300));
  }
  if(assistant_model !== undefined) await upsertSetting(c, 'assistant_model', String(assistant_model || 'openai').trim().slice(0, 100));
  await audit(c, req.user, 'settings.update', null, 'تحديث إعدادات النظام الحقيقية');
 });
 respond(res, { saved: true, message: 'تم حفظ إعدادات النظام وتطبيقها فوراً' });
}));
app.get('/api/admin/gdrive-backup/status',admin,wrap(async(req,res)=>{
 const gdriveSync=require('./services/gdrive-sync');
 respond(res,gdriveSync.getSyncStatus());
}));
app.post('/api/admin/gdrive-backup',admin,allow('locations.write'),wrap(async(req,res)=>{
 const gdriveSync=require('./services/gdrive-sync');
 const result=await gdriveSync.performGoogleDriveBackup();
 respond(res,result);
}));
app.get('/api/admin/dashboard',admin,wrap(async(req,res)=>{
 await closeScheduled();const broad=['super_admin','hr_admin'].includes(req.user.role);
 const accounts=(await db.query("SELECT id,name,branch_id FROM accounts WHERE role='employee' AND active=TRUE AND ($1=1 OR branch_id=$2)",[broad,req.user.branch_id])).rows;
 const today=policy.localDay(),records=await recordsFor(req.user,today,today);
 const active=(await db.query("SELECT r.* FROM duty_records r WHERE state='inside' AND date(shift_start, '+3 hours') = $1 AND ($2=1 OR branch_id=$3)",[today,broad,req.user.branch_id])).rows;
 const fresh=active.filter(r=>r.last_seen&&Date.now()-new Date(r.last_seen)<90000&&r.gps_state==='inside').length;
 respond(res,{
  total:accounts.length,
  present:new Set(records.filter(r=>r.id&&r.first_in).map(r=>r.employee_id)).size,
  inside:fresh,
  uncertain:active.length-fresh,
  late:records.filter(r=>r.late_minutes>0).length,
  records:records.map(r=>({
   ...r,
   counted_minutes:countedMinutes(r),
   ...resolveRecordStatus(r)
  }))
 });
}));
app.post('/api/admin/remind-duty',admin,wrap(async(req,res)=>{
 const now = new Date();
 const nowIso = now.toISOString();
 const broad = ['super_admin','hr_admin'].includes(req.user.role);
 const target = req.body?.target || 'inside';
 const employeeId = req.body?.employee_id ? id(req.body.employee_id) : null;
 const customNote = req.body?.custom_note ? string(req.body.custom_note, 300) : null;

 let targets = [];
 if (target === 'employee' || employeeId) {
   if (!employeeId) error('VALIDATION', 'يرجى تحديد الموظف المستهدف بالإرسال');
   targets = (await db.query(`
     SELECT a.id as employee_id, a.name, a.email, a.identifier, b.name as branch_name, r.id as record_id, r.first_in, r.state
     FROM accounts a
     LEFT JOIN branches b ON b.id = a.branch_id
     LEFT JOIN duty_records r ON r.employee_id = a.id AND r.state = 'inside'
     WHERE a.id = $1 AND ($2=1 OR a.branch_id=$3)
   `, [employeeId, broad, req.user.branch_id])).rows;
   if (!targets.length) {
     error('NOT_FOUND', 'الموظف المحدد غير موجود أو خارج نطاق صلاحيات الفرع');
   }
 } else if (target === 'absent') {
   targets = (await db.query(`
     SELECT a.id as employee_id, a.name, a.email, a.identifier, b.name as branch_name, NULL as record_id, NULL as first_in, 'absent' as state
     FROM accounts a
     LEFT JOIN branches b ON b.id = a.branch_id
     WHERE a.role = 'employee' AND a.active = TRUE AND ($1=1 OR a.branch_id=$2)
       AND a.id NOT IN (
         SELECT employee_id FROM duty_records WHERE state = 'inside'
       )
   `, [broad, req.user.branch_id])).rows;
 } else if (target === 'all') {
   targets = (await db.query(`
     SELECT a.id as employee_id, a.name, a.email, a.identifier, b.name as branch_name, r.id as record_id, r.first_in, r.state
     FROM accounts a
     LEFT JOIN branches b ON b.id = a.branch_id
     LEFT JOIN duty_records r ON r.employee_id = a.id AND r.state = 'inside'
     WHERE a.role = 'employee' AND a.active = TRUE AND ($1=1 OR a.branch_id=$2)
   `, [broad, req.user.branch_id])).rows;
 } else {
   targets = (await db.query(`
     SELECT r.id as record_id, r.employee_id, r.shift_start, r.first_in, r.branch_id, r.state,
            a.name, a.email, a.identifier, b.name as branch_name
     FROM duty_records r
     JOIN accounts a ON a.id = r.employee_id
     LEFT JOIN branches b ON b.id = r.branch_id
     WHERE r.state = 'inside' AND ($1=1 OR a.branch_id=$2)
   `, [broad, req.user.branch_id])).rows;
 }

 let count = 0;
 for (const record of targets) {
   const firstInTime = record.first_in ? new Date(record.first_in).getTime() : now.getTime();
   const hoursOnDuty = Math.max(1, Math.round((now.getTime() - firstInTime) / 3600000));
   const isInquiry = (target === 'absent') || Boolean(req.body?.inquiry);
   const defaultNote = target === 'absent'
     ? 'تذكير بمباشرة الدوام: هل ستباشر دوامك اليوم؟ يرجى تأكيد حضورك أو تقديم عذر لتنظيم سير العمل.'
     : 'يرجى تسجيل الحضور وتأكيد الاستمرار في الدوام';
   const noteToSend = customNote || defaultNote;

   await db.query(`
     INSERT INTO attendance_events(record_id, employee_id, kind, captured_at, details)
     VALUES($1, $2, 'duty_reminder', $3, $4)
   `, [record.record_id || null, record.employee_id, nowIso, JSON.stringify({
     source: 'admin_manual_blast',
     admin_name: req.user.name,
     hours_on_duty: hoursOnDuty,
     target,
     inquiry: isInquiry,
     question: isInquiry ? 'هل ستداوم اليوم؟' : null,
     custom_note: noteToSend,
     triggered_at: nowIso
   })]);

   if (record.email) {
     notifications.notifyDutyReminder(
       { name: record.name, email: record.email, identifier: record.identifier },
       record.branch_name,
       hoursOnDuty,
       noteToSend
     ).catch(err => console.error('[Notification Error] Manual duty reminder failed:', err.message));
   }

   // Dispatch real Web Push to phone even if app is closed
   const pushTitle = isInquiry ? 'تأكيد الحضور — هل ستداوم اليوم؟ ⏰' : 'تذكير إثبات واستمرار الحضور · أساس';
   const fullReminderText = noteToSend;
   const shortReminderBody = noteToSend.length > 140 ? `${noteToSend.slice(0, 137).trim()}…` : noteToSend;
   webpushService.sendPushToAccount(db, record.employee_id, {
     title: pushTitle,
     body: shortReminderBody,
     fullBody: fullReminderText,
     type: isInquiry ? 'attendance_inquiry' : 'duty_reminder',
     priority: 'important',
     senderName: req.user.name || 'الموارد البشرية',
     createdAt: nowIso,
     tag: `duty-reminder-${record.employee_id}-${Date.now()}`,
     url: '/asas?open_reminder=1'
   }).catch(err => console.warn('[WebPush] Manual duty reminder push error:', err.message));

   count++;
 }

 const targetLabel = (target === 'employee' && targets[0])
   ? `الموظف (${targets[0].name})`
   : (target === 'absent' ? 'غير الحاضرين (الغائبين)' : (target === 'all' ? 'كافة الموظفين' : 'الحاضرون بالدوام'));
 await audit(db, req.user, 'duty.reminder_blast', null, `إرسال تذكير دوام فوري لـ ${count} (${targetLabel})`);
 respond(res, {
   success: true,
   reminded_count: count,
   message: count > 0 
     ? `تم إرسال التنبيه الفوري بنجاح لـ ${targetLabel} عبر الإشعارات والجوال`
     : 'لم يتم العثور على موظفين مطابقين لإرسال التذكير.'
 });
}));
app.get('/api/admin/reports.csv',admin,allow('reports.export'),wrap(async(req,res)=>{
 const [from,to]=dateRange(req);
 const cell=v=>'"'+String(v??'').replace(/^[=+@\-\t\r]/,"'$&").replaceAll('"','""')+'"';

 if(req.query.employee_id){
  const empId=id(req.query.employee_id);
  const dossier=await reportService.getEmployeeDossier(req.user,empId,from,to);
  const emp=dossier.employee;
  const sum=dossier.summary;
  const header=['التاريخ','اليوم','الدوام','وقت الدخول','وقت الخروج','الحالة','دقائق التأخير','ساعات العمل الفعلية','ملاحظات'];
  const lines=dossier.timeline.map(t=>[
   t.date,
   t.day_name,
   t.is_workday ? (emp.shift_name || 'دوام رسمي') : 'عطلة أسبوعية',
   t.first_in ? new Date(t.first_in).toLocaleTimeString('ar-YE',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Aden'}) : (t.state === 'absent' ? 'لم يسجل' : '—'),
   t.last_out ? new Date(t.last_out).toLocaleTimeString('ar-YE',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Aden'}) : (t.state === 'inside' ? 'حاضر الآن' : '—'),
   t.status_label,
   t.late_minutes || 0,
   t.work_hours || '0.0',
   t.needs_review ? 'يحتاج مراجعة (سجل غير مكتمل)' : (t.exit_reason_label || '')
  ]);

  const meta=[
   ['سجل الحضور والانصراف الفردي للموظف - نظام أساس'],
   [`الموظف: ${emp.name}`, `الرقم الوظيفي: ${emp.identifier}`, `الفرع: ${emp.branch_name}`, `الوردية: ${emp.shift_name}`],
   [`الفترة من: ${from}`, `إلى: ${to}`, `إجمالي الأيام: ${sum.total_days}`, `أيام الدوام المستحقة: ${sum.work_days}`],
   [`أيام الحضور: ${sum.present_days}`, `أيام الغياب: ${sum.absent_days}`, `مرات التأخير: ${sum.late_days_count} (${sum.total_late_minutes} دقيقة)`],
   [`ساعات العمل الفعلية: ${sum.total_work_hours} ساعة`, `الإجازات: ${sum.leave_days}`, `العطلات الأسبوعية: ${sum.weekend_days}`, `نسبة الالتزام: ${sum.attendance_rate}%`],
   []
  ];

  await audit(db,req.user,'reports.export','employee_dossier','تصدير CSV لسجل موظف',{employee_id:emp.id,count:lines.length});
  return res.type('text/csv').attachment(`asas-employee-${emp.identifier}-${from}-${to}.csv`).send('\uFEFF'+[...meta.map(r=>r.map(cell).join(',')),header.map(cell).join(','),...lines.map(row=>row.map(cell).join(','))].join('\r\n'));
 }

 if(req.query.type==='summary'||req.query.view==='summary'){
  const report=await reportService.getCollectiveReport(req.user,from,to,req.query.branch_id,req.query.search);
  const header=['الرقم الوظيفي','اسم الموظف','الفرع','الوردية','أيام الحضور','أيام الغياب','مرات التأخير','دقائق التأخير','ساعات العمل الفعلية','أيام الإجازة','عطلات أسبوعية','سجلات ناقصة','نسبة الالتزام'];
  const lines=report.employees.map(e=>[
   e.identifier,
   e.name,
   e.branch_name,
   e.shift_name,
   e.present_days,
   e.absent_days,
   e.late_days_count,
   e.total_late_minutes,
   e.total_work_hours,
   e.leave_days,
   e.weekend_days,
   e.incomplete_records_count,
   `${e.attendance_rate}%`
  ]);

  const meta=[
   ['التقرير الجماعي الشامل للحضور والانصراف - نظام أساس'],
   [`الفترة من: ${from}`, `إلى: ${to}`, `إجمالي الموظفين: ${report.overall.total_employees}`, `متوسط الالتزام: ${report.overall.average_attendance_rate}%`],
   [`إجمالي أيام الحضور: ${report.overall.total_present_days}`, `إجمالي أيام الغياب: ${report.overall.total_absent_days}`, `إجمالي ساعات العمل: ${report.overall.total_work_hours} ساعة`, `إجمالي دقائق التأخير: ${report.overall.total_late_minutes} دقيقة`],
   []
  ];

  await audit(db,req.user,'reports.export','collective_summary','تصدير CSV للتقرير الجماعي',{count:lines.length});
  return res.type('text/csv').attachment(`asas-collective-${from}-${to}.csv`).send('\uFEFF'+[...meta.map(r=>r.map(cell).join(',')),header.map(cell).join(','),...lines.map(row=>row.map(cell).join(','))].join('\r\n'));
 }

 const rows=await recordsFor(req.user,from,to);
 const header=['الرقم الوظيفي','الموظف','الفرع','تاريخ الدوام','أول دخول (صنعاء)','آخر خروج (صنعاء)','الحالة التلقائية','سبب الخروج التلقائي','الدقائق المحتسبة','خصم فترات المغادرة'];
 const lines=rows.map(r=>{
  const auto=resolveRecordStatus(r);
  return [
   r.identifier,
   r.name,
   r.branch_name,
   r.shift_start ? new Date(r.shift_start).toLocaleDateString('ar-YE',{timeZone:'Asia/Aden'}) : '—',
   r.first_in ? new Date(r.first_in).toLocaleTimeString('ar-YE',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Aden'}) : 'لم يحضر',
   r.last_out ? new Date(r.last_out).toLocaleTimeString('ar-YE',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Aden'}) : (r.state === 'inside' ? 'حاضر الآن' : '—'),
   auto.status_label,
   auto.exit_reason_label,
   countedMinutes(r)||0,
   r.deduct_away?'نعم':'لا'
  ];
 });
 await audit(db,req.user,'reports.export','attendance','تصدير CSV',{count:rows.length});
 res.type('text/csv').attachment(`asas-attendance-${from}-${to}.csv`).send('\uFEFF'+[header,...lines].map(row=>row.map(cell).join(',')).join('\r\n'));
}));

app.get('/api/admin/reports.txt',admin,allow('reports.export'),wrap(async(req,res)=>{
 const [from,to]=dateRange(req);
 const nowStr=new Date().toLocaleString('ar-YE',{timeZone:'Asia/Aden'});

 if(req.query.employee_id){
  const empId=id(req.query.employee_id);
  const dossier=await reportService.getEmployeeDossier(req.user,empId,from,to);
  const emp=dossier.employee;
  const sum=dossier.summary;
  let content=`========================================================================================================================\r\n`;
  content+=`                                سجل الحضور والانصراف الفردي - نظام أساس\r\n`;
  content+=`                                     توقيت صنعاء، الجمهورية اليمنية\r\n`;
  content+=`========================================================================================================================\r\n`;
  content+=`الموظف         : ${emp.name} (${emp.identifier})\r\n`;
  content+=`الفرع والوردية : ${emp.branch_name} | ${emp.shift_name}\r\n`;
  content+=`الفترة المحددة : من ${from} إلى ${to} (${sum.total_days} يوم | ${sum.work_days} يوم دوام مستحق)\r\n`;
  content+=`ملخص الإحصاءات : حضور: ${sum.present_days} يوم | غياب: ${sum.absent_days} يوم | تأخير: ${sum.late_days_count} مرات (${sum.total_late_minutes} دقيقة)\r\n`;
  content+=`                 ساعات العمل: ${sum.total_work_hours} ساعة | إجازات: ${sum.leave_days} يوم | عطلات: ${sum.weekend_days} يوم | نسبة الالتزام: ${sum.attendance_rate}%\r\n`;
  content+=`------------------------------------------------------------------------------------------------------------------------\r\n`;
  content+=`التاريخ         اليوم       الدخول       الخروج       الحالة                دقائق التأخير  ساعات العمل  ملاحظات\r\n`;
  content+=`------------------------------------------------------------------------------------------------------------------------\r\n`;
  for(const t of dossier.timeline){
   const dateStr=t.date.padEnd(14);
   const dayStr=t.day_name.padEnd(11);
   const inTime=(t.first_in ? new Date(t.first_in).toLocaleTimeString('ar-YE',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Aden'}) : (t.state === 'absent' ? 'لم يسجل' : '—')).padEnd(12);
   const outTime=(t.last_out ? new Date(t.last_out).toLocaleTimeString('ar-YE',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Aden'}) : (t.state === 'inside' ? 'حاضر الآن' : '—')).padEnd(12);
   const status=t.status_label.padEnd(21).slice(0,21);
   const late=String(t.late_minutes||0).padEnd(14);
   const hours=(String(t.work_hours||'0.0') + ' س').padEnd(12);
   const notes=t.needs_review ? 'يحتاج مراجعة (سجل ناقص)' : (t.exit_reason_label || '');
   content+=`${dateStr} ${dayStr} ${inTime} ${outTime} ${status} ${late} ${hours} ${notes}\r\n`;
  }
  content+=`========================================================================================================================\r\n`;
  await audit(db,req.user,'reports.export','employee_dossier','تصدير TXT لسجل موظف',{employee_id:emp.id,count:dossier.timeline.length});
  res.setHeader('Content-Type','text/plain; charset=utf-8');
  return res.attachment(`asas-employee-${emp.identifier}-${from}-${to}.txt`).send('\uFEFF'+content);
 }

 if(req.query.type==='summary'||req.query.view==='summary'){
  const report=await reportService.getCollectiveReport(req.user,from,to,req.query.branch_id,req.query.search);
  let content=`========================================================================================================================\r\n`;
  content+=`                               التقرير الجماعي الشامل للحضور والانصراف - نظام أساس\r\n`;
  content+=`                                        توقيت صنعاء، الجمهورية اليمنية\r\n`;
  content+=`                                       الفترة: من ${from} إلى ${to}\r\n`;
  content+=`========================================================================================================================\r\n`;
  content+=`تاريخ ووقت الإصدار  : ${nowStr} (بتوقيت صنعاء)\r\n`;
  content+=`إجمالي الموظفين     : ${report.overall.total_employees} موظف\r\n`;
  content+=`إجمالي أيام الحضور   : ${report.overall.total_present_days} يوم | الغياب: ${report.overall.total_absent_days} يوم | ساعات العمل: ${report.overall.total_work_hours} ساعة\r\n`;
  content+=`إجمالي مرات التأخير : ${report.overall.total_late_days} (${report.overall.total_late_minutes} دقيقة) | متوسط نسبة الالتزام: ${report.overall.average_attendance_rate}%\r\n`;
  content+=`------------------------------------------------------------------------------------------------------------------------\r\n`;
  content+=`الرقم   الموظف               الفرع          حضور   غياب   تأخير   دقائق   ساعات العمل   إجازات   الالتزام\r\n`;
  content+=`------------------------------------------------------------------------------------------------------------------------\r\n`;
  for(const e of report.employees){
   const id=String(e.identifier||'').padEnd(7).slice(0,7);
   const name=(e.name||'').padEnd(20).slice(0,20);
   const branch=(e.branch_name||'').padEnd(14).slice(0,14);
   const p=String(e.present_days).padEnd(6);
   const a=String(e.absent_days).padEnd(6);
   const l=String(e.late_days_count).padEnd(7);
   const lm=String(e.total_late_minutes).padEnd(7);
   const wh=(e.total_work_hours + ' س').padEnd(13);
   const lv=String(e.leave_days).padEnd(8);
   const rate=`${e.attendance_rate}%`;
   content+=`${id} ${name} ${branch} ${p} ${a} ${l} ${lm} ${wh} ${lv} ${rate}\r\n`;
  }
  content+=`========================================================================================================================\r\n`;
  await audit(db,req.user,'reports.export','collective_summary','تصدير TXT للتقرير الجماعي',{count:report.employees.length});
  res.setHeader('Content-Type','text/plain; charset=utf-8');
  return res.attachment(`asas-collective-${from}-${to}.txt`).send('\uFEFF'+content);
 }

 const rows=await recordsFor(req.user,from,to);
 const nowStrOld=new Date().toLocaleString('ar-YE',{timeZone:'Asia/Aden'});
 let content=`========================================================================================================================\r\n`;
 content+=`                                      تقرير الحضور والانصراف - نظام أساس\r\n`;
 content+=`                                        توقيت صنعاء، الجمهورية اليمنية\r\n`;
 content+=`                                       الفترة: من ${from} إلى ${to}\r\n`;
 content+=`========================================================================================================================\r\n`;
 content+=`تاريخ ووقت الإصدار : ${nowStrOld} (بتوقيت صنعاء)\r\n`;
 content+=`إجمالي السجلات     : ${rows.length}\r\n`;
 content+=`------------------------------------------------------------------------------------------------------------------------\r\n`;
 content+=`الموظف               الرقم الوظيفي   الفرع          الدخول       الخروج       الحالة                سبب الخروج                     الدقائق\r\n`;
 content+=`------------------------------------------------------------------------------------------------------------------------\r\n`;
 for(const r of rows){
  const auto=resolveRecordStatus(r);
  const name=(r.name||'').padEnd(20).slice(0,20);
  const id=(r.identifier||'').padEnd(14).slice(0,14);
  const branch=(r.branch_name||'').padEnd(14).slice(0,14);
  const inTime=(r.first_in ? new Date(r.first_in).toLocaleTimeString('ar-YE',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Aden'}) : 'لم يحضر').padEnd(12);
  const outTime=(r.last_out ? new Date(r.last_out).toLocaleTimeString('ar-YE',{hour:'2-digit',minute:'2-digit',timeZone:'Asia/Aden'}) : (r.state === 'inside' ? 'حاضر الآن' : '—')).padEnd(12);
  const state=(auto.status_label||'').padEnd(20).slice(0,20);
  const reason=(auto.exit_reason_label||'').padEnd(30).slice(0,30);
  const mins=String(countedMinutes(r)||0).padEnd(8);
  content+=`${name} ${id} ${branch} ${inTime} ${outTime} ${state} ${reason} ${mins}\r\n`;
 }
 content+=`========================================================================================================================\r\n`;
 await audit(db,req.user,'reports.export','attendance','تصدير TXT',{count:rows.length});
 res.setHeader('Content-Type','text/plain; charset=utf-8');
 res.attachment(`asas-attendance-${from}-${to}.txt`).send('\uFEFF'+content);
}));

app.get(['/api/admin/reports.doc','/api/admin/reports.docx'],admin,allow('reports.export'),wrap(async(req,res)=>{
 const [from,to]=dateRange(req);

 if(req.query.employee_id){
  const empId=id(req.query.employee_id);
  const dossier=await reportService.getEmployeeDossier(req.user,empId,from,to);
  const emp=dossier.employee;
  const buf=docxExport.generateEmployeeDossierDocx(dossier,from,to);
  await audit(db,req.user,'reports.export','employee_dossier','تصدير Word (قالب رسمي) لسجل موظف',{employee_id:emp.id,count:dossier.timeline.length});
  res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  return res.attachment(`asas-employee-${emp.identifier}-${from}-${to}.docx`).send(buf);
 }

 if(req.query.type==='summary'||req.query.view==='summary'){
  const report=await reportService.getCollectiveReport(req.user,from,to,req.query.branch_id,req.query.search);
  const buf=docxExport.generateCollectiveSummaryDocx(report,from,to);
  await audit(db,req.user,'reports.export','collective_summary','تصدير Word (قالب رسمي) للتقرير الجماعي',{count:report.employees.length});
  res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  return res.attachment(`asas-collective-${from}-${to}.docx`).send(buf);
 }

 const rows=await recordsFor(req.user,from,to);
 const mappedRows=rows.map(r=>({
  ...r,
  counted_minutes:countedMinutes(r),
  ...resolveRecordStatus(r)
 }));
 const buf=docxExport.generateDutyRecordsDocx(mappedRows,from,to);
 await audit(db,req.user,'reports.export','attendance','تصدير Word (قالب رسمي)',{count:rows.length});
 res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.wordprocessingml.document');
 return res.attachment(`asas-attendance-${from}-${to}.docx`).send(buf);
}));

app.get('/api/admin/audit',admin,allow('audit.read'),wrap(async(req,res)=>{
 if(req.user.role!=='super_admin')error('FORBIDDEN','سجل النظام لمدير النظام فقط',403);
 respond(res,(await db.query('SELECT l.*,a.name AS actor FROM audit_log l LEFT JOIN accounts a ON a.id=l.actor_id ORDER BY id DESC LIMIT 200')).rows);
}));
app.get('/api/leave',wrap(async(req,res)=>{
 const isEmployee=req.user.role==='employee',broad=['super_admin','hr_admin'].includes(req.user.role);
 const rows=await db.query('SELECT l.*,a.name FROM leave_requests l JOIN accounts a ON a.id=l.employee_id WHERE ($1=1 AND l.employee_id=$2) OR ($1=0 AND ($3=1 OR a.branch_id=$4)) ORDER BY l.id DESC LIMIT 200',[isEmployee,req.user.id,broad,req.user.branch_id]);respond(res,rows.rows);
}));
app.post('/api/leave',employee,wrap(async(req,res)=>{
 const b=req.body;const [from,to]=dateRange({query:{from:b.from_date,to:b.to_date}});const reason=string(b.reason,1000);
 respond(res,await db.transaction(async c=>{await c.query('SELECT id FROM accounts WHERE id=$1',[req.user.id]);const overlap=await c.query("SELECT id FROM leave_requests WHERE employee_id=$1 AND status IN ('pending','approved') AND substr(from_date,1,10)<=$3 AND substr(to_date,1,10)>=$2",[req.user.id,from,to]);if(overlap.rows.length)error('OVERLAP','لديك طلب متداخل',409);return (await c.query('INSERT INTO leave_requests(employee_id,from_date,to_date,reason) VALUES($1,$2,$3,$4) RETURNING *',[req.user.id,from,to,reason])).rows[0];}));
}));
app.patch('/api/leave/:id',admin,allow('leave.review'),wrap(async(req,res)=>{
 const b=req.body;if(!['approved','rejected'].includes(b.status))error('VALIDATION','قرار غير صالح');const comment=string(b.comment,1000);
 respond(res,await db.transaction(async c=>{
  const row=(await c.query('SELECT l.*,a.name,a.email,a.branch_id FROM leave_requests l JOIN accounts a ON a.id=l.employee_id WHERE l.id=$1',[id(req.params.id)])).rows[0];
  if(!row)error('NOT_FOUND','الطلب غير موجود',404);
  scope(req.user,row.branch_id);
  if(row.status!=='pending')error('CONFLICT','تمت مراجعة الطلب',409);
  await c.query('UPDATE leave_requests SET status=$1,comment=$2,reviewed_by=$3 WHERE id=$4',[b.status,comment,req.user.id,row.id]);
  await audit(c,req.user,'leave.review',row.id,comment,{status:b.status});
  notifications.notifyLeaveUpdate({name:row.name,email:row.email},{...row,comment},b.status).catch(err=>console.error('[Notification Error] Leave update email failed:',err.message));
  return {updated:true};
 }));
}));

// ─── Exit Permits (تصريح خروج / إعفاء إيقاف الـ GPS) ─────────────────────────
app.get('/api/exit-permits', wrap(async (req, res) => {
 const isEmployee = req.user.role === 'employee';
 const broad = ['super_admin', 'hr_admin'].includes(req.user.role);
 const rows = (await db.query(
  `SELECT ep.*, a.name, a.identifier, a.branch_id, b.name AS branch_name, rev.name AS reviewer_name
   FROM exit_permits ep
   JOIN accounts a ON a.id = ep.employee_id
   LEFT JOIN branches b ON b.id = a.branch_id
   LEFT JOIN accounts rev ON rev.id = ep.reviewed_by
   WHERE ($1 = 1 AND ep.employee_id = $2)
      OR ($1 = 0 AND ($3 = 1 OR a.branch_id = $4))
   ORDER BY CASE WHEN ep.status = 'pending' THEN 0 ELSE 1 END, ep.id DESC
   LIMIT 200`,
  [isEmployee, req.user.id, broad, req.user.branch_id]
 )).rows;
 if (isEmployee) {
  const active = await hasActiveExitPermit(db, req.user.id);
  return respond(res, { permits: rows, active_permit: active });
 }
 respond(res, rows);
}));

app.post('/api/exit-permits', wrap(async (req, res) => {
 const b = req.body || {};
 const reason = string(b.reason || 'تصريح خروج', 500);
 const todayAden = policy.localDay(new Date());
 const isAdminUser = req.user.role !== 'employee';
 const rawDate = typeof b.permit_date === 'string' ? b.permit_date.trim() : todayAden;
 const permitDate = (isAdminUser && rawDate === 'permanent') ? 'permanent' : (/^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : todayAden);
 const fromTime = typeof b.from_time === 'string' ? b.from_time.trim().slice(0, 10) : '';
 const toTime = typeof b.to_time === 'string' ? b.to_time.trim().slice(0, 10) : '';

 if (isAdminUser && b.employee_id) {
  if (!permission(req.user, 'leave.review') && !permission(req.user, 'employees.write')) {
   error('FORBIDDEN', 'لا تملك صلاحية منح تصريح خروج', 403);
  }
  const targetId = id(b.employee_id);
  const emp = (await db.query('SELECT id, name, branch_id FROM accounts WHERE id=$1 AND active=TRUE', [targetId])).rows[0];
  if (!emp) error('NOT_FOUND', 'الموظف غير موجود', 404);
  scope(req.user, emp.branch_id);
  const adminNote = typeof b.admin_note === 'string' ? b.admin_note.trim().slice(0, 400) : '';
  const created = await db.transaction(async c => {
   const inserted = (await c.query(
    `INSERT INTO exit_permits(employee_id, reason, permit_date, from_time, to_time, status, source, reviewed_by, admin_note)
     VALUES($1, $2, $3, $4, $5, 'approved', 'admin', $6, $7) RETURNING *`,
    [targetId, reason, permitDate, fromTime, toTime, req.user.id, adminNote]
   )).rows[0];
   await audit(c, req.user, 'exit_permit.grant', inserted.id, reason, { employee_id: targetId, permit_date: permitDate });
   return inserted;
  });
  webpushService.sendPushToAccount(db, targetId, {
   title: 'تم منحك تصريح خروج معتمد ✅',
   body: permitDate === 'permanent' ? `تم منحك تصريح خروج دائم (${reason})` : `تم منحك تصريح خروج لليوم (${reason})`,
   fullBody: `تم اعتماد تصريح خروج لك من قِبل ${req.user.name}. السبب: ${reason}`,
   type: 'exit_permit',
   priority: 'important',
   senderName: req.user.name || 'الإدارة',
   url: '/asas'
  }).catch(() => {});
  return respond(res, created);
 }

 // Employee request
 const created = await db.transaction(async c => {
  const existingPending = (await c.query(
   "SELECT id FROM exit_permits WHERE employee_id=$1 AND permit_date=$2 AND status IN ('pending','approved') LIMIT 1",
   [req.user.id, permitDate]
  )).rows[0];
  if (existingPending) error('CONFLICT', 'لديك تصريح خروج معلق أو معتمد لنفس اليوم بالفعل', 409);
  return (await c.query(
   `INSERT INTO exit_permits(employee_id, reason, permit_date, from_time, to_time, status, source)
    VALUES($1, $2, $3, $4, $5, 'pending', 'employee') RETURNING *`,
   [req.user.id, reason, permitDate, fromTime, toTime]
  )).rows[0];
 });
 respond(res, created);
}));

app.patch('/api/exit-permits/:id', admin, wrap(async (req, res) => {
 if (!permission(req.user, 'leave.review') && !permission(req.user, 'employees.write')) {
  error('FORBIDDEN', 'لا تملك صلاحية مراجعة تصاريح الخروج', 403);
 }
 const b = req.body || {};
 if (!['approved', 'rejected', 'revoked'].includes(b.status)) error('VALIDATION', 'حالة التصريح غير صالحة');
 const adminNote = typeof b.admin_note === 'string' ? b.admin_note.trim().slice(0, 400) : '';
 const result = await db.transaction(async c => {
  const row = (await c.query(
   'SELECT ep.*, a.name, a.branch_id FROM exit_permits ep JOIN accounts a ON a.id = ep.employee_id WHERE ep.id = $1',
   [id(req.params.id)]
  )).rows[0];
  if (!row) error('NOT_FOUND', 'تصريح الخروج غير موجود', 404);
  scope(req.user, row.branch_id);
  const updated = (await c.query(
   `UPDATE exit_permits
    SET status = $1, admin_note = $2, reviewed_by = $3, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE id = $4 RETURNING *`,
   [b.status, adminNote, req.user.id, row.id]
  )).rows[0];
  await audit(c, req.user, `exit_permit.${b.status}`, row.id, adminNote || row.reason, { employee_id: row.employee_id });
  return { updated, empName: row.name };
 });
 const msgMap = {
  approved: 'تمت الموافقة على تصريح الخروج الخاص بك ✅',
  rejected: 'تم رفض طلب تصريح الخروج',
  revoked: 'تم إلغاء تصريح الخروج الخاص بك من قِبل الإدارة'
 };
 webpushService.sendPushToAccount(db, result.updated.employee_id, {
  title: 'تحديث تصريح الخروج · أساس',
  body: msgMap[b.status],
  fullBody: `${msgMap[b.status]}${adminNote ? ` — ملاحظة: ${adminNote}` : ''}`,
  type: 'exit_permit',
  priority: 'important',
  senderName: req.user.name || 'الإدارة',
  url: '/asas'
 }).catch(() => {});
 respond(res, result.updated);
}));
app.get('/api/admin/assistant/policies/:id',admin,allow('employees.read'),wrap(async(req,res)=>{
 const targetId=id(req.params.id);
 const acc=(await db.query('SELECT id, branch_id FROM accounts WHERE id=$1',[targetId])).rows[0];
 if(!acc)error('NOT_FOUND','الحساب غير موجود',404);
 if(acc.branch_id)scope(req.user,acc.branch_id);
 respond(res,await assistantService.getUserPolicyAdminView(targetId));
}));

app.put('/api/admin/assistant/policies/:id',admin,allow('employees.write'),wrap(async(req,res)=>{
 const targetId=id(req.params.id);
 const acc=(await db.query('SELECT id, branch_id FROM accounts WHERE id=$1',[targetId])).rows[0];
 if(!acc)error('NOT_FOUND','الحساب غير موجود',404);
 if(acc.branch_id)scope(req.user,acc.branch_id);
 const updated=await assistantService.saveUserPolicyAdmin(targetId,req.user,req.body||{});
 await audit(db,req.user,'assistant.policy.update',targetId,'تحديث قيود المساعد الذكي للمستخدم',updated);
 respond(res,updated);
}));

app.get('/api/assistant/status', wrap(async (req, res) => {
 respond(res, await assistantService.getAssistantStatusForUser(req.user));
}));

app.post('/api/assistant', rateLimit({ windowMs: 60000, max: 20, keyGenerator: (req) => String(req.user?.id || req.ip), standardHeaders: true, legacyHeaders: false }), wrap(async (req, res) => {
 await closeScheduled();
 const msgs = Array.isArray(req.body?.messages) ? req.body.messages.slice(-8) : [];
 const lastUser = [...msgs].reverse().find(m => m && m.role === 'user' && typeof m.content === 'string');
 const question = lastUser ? lastUser.content : '';
 const result = await assistantService.askAssistant({
  user: req.user,
  history: msgs,
  question,
  helpers: { recordsFor, countedMinutes }
 });
 respond(res, { reply: result.reply, quota: result.meta.quota, meta: result.meta });
}));

app.use((req,res)=>res.status(404).json({success:false,error:'NOT_FOUND',message:'المسار غير موجود'}));
app.use((err,req,res,next)=>{
 const conflict=err.code==='23505',validation=err.code==='23503'||err.code==='23514'||err.type==='entity.parse.failed';
 const status=err.statusCode||(conflict?409:validation?400:500);
 if(status===500)console.error('Request failed:',err.message);
 res.status(status).json({success:false,error:err.isOperational?err.code:'REQUEST_FAILED',message:err.isOperational?err.message:conflict?'السجل موجود مسبقاً':validation?'تحقق من البيانات المدخلة':'تعذر تنفيذ العملية'});
});
module.exports=app;
