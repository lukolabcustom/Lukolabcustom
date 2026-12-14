const { put } = require('@vercel/blob');
const crypto = require('crypto');
function token(){return crypto.createHmac('sha256',process.env.ADMIN_PASSWORD).update('luko-lab-admin-session').digest('hex')}
function isAdmin(req){const m=(req.headers.cookie||'').match(/(?:^|;\s*)luko_admin=([^;]+)/);return !!(m&&process.env.ADMIN_PASSWORD&&m[1]===token())}
module.exports=async function(req,res){
 if(req.method!=='POST')return res.status(405).json({error:'Metodo non consentito'});
 if(!isAdmin(req))return res.status(401).json({error:'Non autorizzato'});
 try{const {filename,contentType,data,folder}=req.body||{};if(!filename||!data)return res.status(400).json({error:'Foto mancante'});
 const allowed=['image/jpeg','image/png','image/webp'];if(!allowed.includes(contentType))return res.status(400).json({error:'Formato foto non supportato'});
 const dir=folder==='lookbook'?'lookbook':'products';const b64=data.includes(',')?data.split(',')[1]:data;const buffer=Buffer.from(b64,'base64');
 if(!buffer.length||buffer.length>8*1024*1024)return res.status(400).json({error:'La foto è troppo grande o non valida'});
 const safe=filename.replace(/[^a-zA-Z0-9._-]/g,'-').toLowerCase();const path=dir+'/'+Date.now()+'-'+Math.random().toString(36).slice(2,8)+'-'+safe;
 const blob=await put(path,buffer,{access:'public',contentType});return res.status(200).json({ok:true,url:blob.url});
 }catch(e){console.error('UPLOAD ERROR:',e);return res.status(500).json({error:e.message||'Errore durante il caricamento della foto'})}
};
