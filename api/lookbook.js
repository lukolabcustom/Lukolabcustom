const { put, list, del } = require('@vercel/blob');
const crypto = require('crypto');
const PREFIX='lookbook-data/catalog-';
function token(){return crypto.createHmac('sha256',process.env.ADMIN_PASSWORD).update('luko-lab-admin-session').digest('hex')}
function isAdmin(req){const m=(req.headers.cookie||'').match(/(?:^|;\s*)luko_admin=([^;]+)/);return !!(m&&process.env.ADMIN_PASSWORD&&m[1]===token())}
async function read(){const r=await list({prefix:PREFIX});const b=(r.blobs||[]).sort((a,c)=>new Date(c.uploadedAt)-new Date(a.uploadedAt))[0];if(!b)return{photos:[],url:null};const response=await fetch(b.url,{cache:'no-store'});if(!response.ok)throw Error('Impossibile leggere il Lookbook');const d=await response.json();return{photos:Array.isArray(d.photos)?d.photos:[],url:b.url}}
async function save(photos,old){const b=await put(PREFIX+Date.now()+'-'+crypto.randomBytes(5).toString('hex')+'.json',JSON.stringify({photos}),{access:'public',contentType:'application/json'});if(old){try{await del(old)}catch(e){console.warn('Catalogo precedente non eliminato',e)}}return b}
module.exports=async function(req,res){try{
 if(req.method==='GET'){const d=await read();return res.status(200).json({photos:d.photos})}
 if(!['POST','PATCH','DELETE'].includes(req.method))return res.status(405).json({error:'Metodo non consentito'});
 if(!isAdmin(req))return res.status(401).json({error:'Non autorizzato'});
 const d=await read(),photos=d.photos;
 if(req.method==='POST'){const {action,url,alt}=req.body||{};if(action!=='add'||typeof url!=='string'||!/^https:\/\//i.test(url))return res.status(400).json({error:'Dati foto non validi'});if(photos.some(p=>p.url===url))return res.status(200).json({ok:true,photos});const next=[...photos,{id:crypto.randomBytes(12).toString('hex'),url,alt:typeof alt==='string'?alt.slice(0,180):''}];await save(next,d.url);return res.status(200).json({ok:true,photos:next})}
 if(req.method==='PATCH'){const {action,ids}=req.body||{};if(action!=='reorder'||!Array.isArray(ids)||ids.length!==photos.length||new Set(ids).size!==photos.length||ids.some(id=>!photos.some(p=>p.id===id)))return res.status(400).json({error:'Ordine foto non valido'});const map=new Map(photos.map(p=>[p.id,p]));const next=ids.map(id=>map.get(id));await save(next,d.url);return res.status(200).json({ok:true,photos:next})}
 const {id}=req.body||{};const photo=photos.find(p=>p.id===id);if(!photo)return res.status(404).json({error:'Foto non trovata'});const next=photos.filter(p=>p.id!==id);await save(next,d.url);try{await del(photo.url)}catch(e){console.warn('Foto non eliminata da Blob',e)}return res.status(200).json({ok:true,photos:next});
 }catch(e){console.error('LOOKBOOK ERROR:',e);return res.status(500).json({error:e.message||'Errore Lookbook'})}};
