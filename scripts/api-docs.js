import fs from 'node:fs/promises';
import { z } from 'zod';
import { ROLES, catalogSchemas, settingSchemas, userSchema } from '../src/lib/schemas.js';
import { collections } from '../src/modules/catalog.js';

const jsonSchema = (schema) => { const { $schema, ...result } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }); return result; };
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const body = (schema, type = 'application/json') => ({ required: true, content: { [type]: { schema } } });
const response = (description, schema) => ({ description, ...(schema ? { content: { 'application/json': { schema } } } : {}) });
const schemas = {
  Error: { type:'object',required:['message','code'],properties:{message:{type:'string'},code:{type:'string'},errors:{type:'array',items:{type:'object'}}} },
  User: jsonSchema(userSchema),
};
for (const [key,schema] of Object.entries({...catalogSchemas,...settingSchemas})) schemas[key]=jsonSchema(schema);
const spec={openapi:'3.1.0',info:{title:'MIO API',version:'1.0.0',description:'API de MÍO. Montos enteros en COP. Sesión en cookie httpOnly; escrituras requieren Origin permitido. La tienda es un catálogo: los productos se compran en la sede.'},servers:[{url:'http://localhost:3001/api'}],paths:{},components:{securitySchemes:{session:{type:'apiKey',in:'cookie',name:'mio-sid',description:'En producción: __Host-mio-sid, cookie Secure.'}},schemas}};
const errors=Object.fromEntries([400,401,403,404,409,413,428,429,500,503].map((code)=>[code,response('Solicitud rechazada; consulta message y code.',ref('Error'))]));
function add(path,method,summary,{requestSchema,responseSchema,status=200,security=[],description='',parameters=[],contentType}={}){
  const pathParams=[...path.matchAll(/\{(\w+)\}/g)].map((m)=>({name:m[1],in:'path',required:true,schema:{type:'string'}}));
  if(!['get','head'].includes(method))parameters=[{name:'Origin',in:'header',required:true,schema:{type:'string'},example:'http://localhost:5173'},...parameters];
  spec.paths[path]||={};
  spec.paths[path][method]={summary,description,security,parameters:[...pathParams,...parameters],...(requestSchema?{requestBody:body(requestSchema,contentType)}:{}),responses:{[status]:response('Operación completada.',responseSchema),...errors}};
}
const session=[{session:[]}];
add('/health','get','Estado de API y base de datos',{responseSchema:{type:'object',properties:{service:{type:'string'},status:{type:'string'},database:{type:'string'}}}});
add('/bootstrap','get','Contenido público y datos privados según sesión',{description:'Nunca devuelve hashes ni tokens. Público: solo contenido activo; usuarios y seguridad solo para admin. admin y recepcion ven también productos y categorías inactivos.',responseSchema:{type:'object',properties:{...Object.fromEntries(['content','contact','seo','store','security'].map(k=>[k,ref(k)])),...Object.fromEntries(Object.keys(collections).map(k=>[k,{type:'array',items:ref(k)}])),users:{type:'array',items:ref('User')}}}});
add('/auth/login','post','Ingresar o solicitar código de verificación',{requestSchema:{type:'object',required:['email','password'],properties:{email:{type:'string',format:'email'},password:{type:'string'}}},description:'Devuelve el usuario directamente y establece cookie. Si twoFactor está activo y el dispositivo es nuevo: {requiresTwoFactor:true,challenge}; no crea sesión todavía.',responseSchema:{oneOf:[ref('User'),{type:'object',properties:{requiresTwoFactor:{const:true},challenge:{type:'string'}}}]}});
add('/auth/verify','post','Confirmar código de acceso',{requestSchema:{type:'object',required:['challenge','code'],properties:{challenge:{type:'string',minLength:64,maxLength:64},code:{type:'string',pattern:'^\\d{6}$'}}},responseSchema:ref('User'),description:'Código por correo, 10 minutos, máximo 5 intentos. Recuerda el dispositivo durante 30 días.'});
add('/auth/me','get','Usuario de la sesión actual',{security:session,responseSchema:ref('User'),parameters:[{name:'check',in:'query',schema:{type:'string',enum:['1']},description:'Verifica sin prolongar la inactividad.'}]});
add('/auth/logout','post','Revocar sesión actual',{status:204});
add('/auth/recover','post','Solicitar recuperación',{status:204,requestSchema:{type:'object',required:['email'],properties:{email:{type:'string',format:'email'}}},description:'Respuesta idéntica para correo existente o desconocido. Enlace de un uso válido durante 30 minutos.'});
add('/auth/reset','post','Crear contraseña desde invitación o recuperación',{status:204,requestSchema:{type:'object',required:['token','password'],properties:{token:{type:'string',minLength:64,maxLength:64},password:{type:'string',minLength:10,maxLength:200}}},description:'Consume enlace y revoca sesiones y dispositivos del usuario. Invitaciones válidas por 48 horas.'});
for(const [key,def]of Object.entries(collections)){
  const base=`/${def.path}`;
  const description=`Roles: ${def.roles.join(', ')}.`;
  add(base,'get',`Listar ${key}`,{security:session,description,responseSchema:{type:'array',items:ref(key)}});
  add(base,'post',`Crear ${key}`,{security:session,description,requestSchema:ref(key),responseSchema:ref(key),status:201});
  add(`${base}/{id}`,'put',`Guardar ${key}`,{security:session,description:`${description} Categorías admiten creación por PUT con identificador elegido por el frontend.`,requestSchema:ref(key),responseSchema:ref(key)});
  if(key==='products') spec.paths[`${base}/{id}`].put.description += ' Exige version del producto leído: falta=428, cambió=409 STALE_PRODUCT. Esto evita restaurar stock vendido desde un formulario antiguo.';
  add(`${base}/{id}`,'delete',`Eliminar ${key}`,{security:session,description:`${description} Devuelve 409 si tiene relaciones que impiden borrarlo.`,status:204});
  add(`${base}/order`,'put',`Ordenar ${key}`,{security:session,description:`${description} Exige todos los identificadores existentes, sin repetidos.`,status:204,requestSchema:{type:'object',required:['ids'],properties:{ids:{type:'array',items:{type:'string'},uniqueItems:true}}}});
}
for(const key of Object.keys(settingSchemas))add(`/${key}`,'put',`Guardar ${key}`,{security:session,description:['store','security'].includes(key)?'Solo admin.':'Roles admin y contenido.',requestSchema:ref(key),responseSchema:ref(key)});
schemas.Patient={type:'object',required:['id','firstName','lastName','docType','doc'],properties:{id:{type:'string'},firstName:{type:'string'},lastName:{type:'string'},docType:{enum:['CC','TI','CE','PA']},doc:{type:'string',description:'Sin puntos, espacios ni guiones.'},phone:{type:'string'},email:{type:'string'},notes:{type:'string'},createdAt:{type:'string',format:'date-time'},updatedAt:{type:'string',format:'date-time'}}};
add('/patients','get','Buscar pacientes',{security:session,description:'Roles admin, recepcion y consulta. q busca en nombre (sin tildes), documento o celular; los comodines se tratan como texto.',parameters:[{name:'q',in:'query',schema:{type:'string',maxLength:200}},{name:'limit',in:'query',schema:{type:'integer',minimum:1,maximum:200,default:50}},{name:'offset',in:'query',schema:{type:'integer',minimum:0,default:0}}],responseSchema:{type:'object',properties:{items:{type:'array',items:ref('Patient')},total:{type:'integer'},limit:{type:'integer'},offset:{type:'integer'}}}});
add('/patients/{id}','get','Ficha del paciente con sus citas',{security:session,description:'Roles admin, recepcion y consulta.',responseSchema:{type:'object',properties:{patient:ref('Patient'),appointments:{type:'array',items:{type:'object'}}}}});
add('/patients/{id}','put','Actualizar paciente',{security:session,description:'Roles admin y recepcion. Guarda el contacto anterior en el historial y quita la marca «Revisar datos» de sus citas.',requestSchema:ref('Patient'),responseSchema:ref('Patient')});
add('/users','get','Listar usuarios',{security:session,description:'Solo admin.',responseSchema:{type:'array',items:ref('User')}});
for(const url of ['/users','/users/invite'])add(url,'post','Invitar usuario por correo',{security:session,status:201,description:'Solo admin. No permite asignar owner ni contraseña por este endpoint.',requestSchema:{type:'object',required:['name','email','role'],properties:{name:{type:'string'},email:{type:'string',format:'email'},role:{enum:ROLES}}},responseSchema:ref('User')});
add('/users/{id}','put','Actualizar usuario',{security:session,requestSchema:ref('User'),responseSchema:ref('User'),description:'Solo admin. Protege titular, administrador actual y último administrador activo. Desactivar, cambiar correo o rol revoca sesiones.'});
add('/users/{id}','delete','Revocar usuario',{security:session,status:204,description:'Solo admin. Protege titular, usuario actual y último administrador activo.'});
add('/uploads','post','Subir imagen',{security:session,status:201,description:'Roles admin, contenido y recepcion. Máximo 5 MB por defecto. Verifica bytes reales, limita dimensiones y convierte a WebP sin metadatos. URL pública en /uploads/images/.',contentType:'multipart/form-data',requestSchema:{type:'object',required:['file'],properties:{file:{type:'string',format:'binary'}}},responseSchema:{type:'object',properties:{url:{type:'string'}}}});
await fs.mkdir(new URL('../docs/',import.meta.url),{recursive:true});
await fs.writeFile(new URL('../docs/openapi.json',import.meta.url),JSON.stringify(spec,null,2)+'\n');
console.log(`OpenAPI generado: ${Object.keys(spec.paths).length} rutas.`);
