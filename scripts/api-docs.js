import fs from 'node:fs/promises';
import { z } from 'zod';
import { catalogSchemas, orderSchema, settingSchemas, userSchema } from '../src/lib/schemas.js';
import { collections } from '../src/modules/catalog.js';

const jsonSchema = (schema) => { const { $schema, ...result } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }); return result; };
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const body = (schema, type = 'application/json') => ({ required: true, content: { [type]: { schema } } });
const response = (description, schema) => ({ description, ...(schema ? { content: { 'application/json': { schema } } } : {}) });
const schemas = {
  Error: { type:'object',required:['message','code'],properties:{message:{type:'string'},code:{type:'string'},errors:{type:'array',items:{type:'object'}}} },
  User: jsonSchema(userSchema),
  OrderInput: jsonSchema(orderSchema),
  Order: { type:'object',required:['id','ref','createdAt','customer','delivery','items','subtotal','shippingFee','total','payment','shipping'],properties:{
    id:{type:'string'},ref:{type:'string'},createdAt:{type:'string',format:'date-time'},customer:jsonSchema(orderSchema.shape.customer),delivery:jsonSchema(orderSchema.shape.delivery),
    items:{type:'array',items:{type:'object',properties:{productId:{type:'string'},name:{type:'string'},price:{type:'integer'},qty:{type:'integer'}}}},subtotal:{type:'integer'},shippingFee:{type:'integer'},total:{type:'integer'},
    payment:{type:'object',properties:{status:{enum:['aprobado','pendiente','rechazado','anulado','error']},ref:{type:'string'},method:{type:'string'},updatedAt:{type:'string'},local:{type:'boolean'}}},
    shipping:{type:'object',properties:{status:{enum:['pendiente','en-preparacion','enviado','listo','entregado','cancelado']},history:{type:'array',items:{type:'object'}}}},
  }},
};
for (const [key,schema] of Object.entries({...catalogSchemas,...settingSchemas})) schemas[key]=jsonSchema(schema);
schemas.PublicStore = { ...schemas.store, properties: { ...schemas.store.properties, payment: { type: 'object', required: ['mode','methods'], properties: { mode: { type:'string' }, methods: { type:'string' } }, additionalProperties: false } } };
delete schemas.PublicStore.properties.alertsEmail;
const spec={openapi:'3.1.0',info:{title:'MIO API',version:'1.0.0',description:'API de MIO. Montos enteros en COP. Sesión en cookie httpOnly; escrituras requieren Origin permitido. Pagos locales de prueba, sin cobros reales.'},servers:[{url:'http://localhost:3001/api'}],paths:{},components:{securitySchemes:{session:{type:'apiKey',in:'cookie',name:'mio-sid',description:'En producción: __Host-mio-sid, cookie Secure.'},orderAccess:{type:'apiKey',in:'header',name:'X-Order-Token',description:'accessToken entregado al crear el pedido. Se guarda solo su hash en la BD.'}},schemas}};
const errors=Object.fromEntries([400,401,403,404,409,413,428,429,500,503].map((code)=>[code,response('Solicitud rechazada; consulta message y code.',ref('Error'))]));
function add(path,method,summary,{requestSchema,responseSchema,status=200,security=[],description='',parameters=[],contentType}={}){
  const pathParams=[...path.matchAll(/\{(\w+)\}/g)].map((m)=>({name:m[1],in:'path',required:true,schema:{type:'string'}}));
  if(!['get','head'].includes(method))parameters=[{name:'Origin',in:'header',required:true,schema:{type:'string'},example:'http://localhost:5173'},...parameters];
  spec.paths[path]||={};
  spec.paths[path][method]={summary,description,security,parameters:[...pathParams,...parameters],...(requestSchema?{requestBody:body(requestSchema,contentType)}:{}),responses:{[status]:response('Operación completada.',responseSchema),...errors}};
}
const session=[{session:[]}];
add('/health','get','Estado de API y base de datos',{responseSchema:{type:'object',properties:{status:{type:'string'},database:{type:'string'},paymentMode:{type:'string'}}}});
add('/bootstrap','get','Contenido público y datos privados según sesión',{description:'Nunca devuelve hashes ni tokens. Público: solo contenido activo; usuarios y seguridad solo para admin. Pedidos: admin, ventas y consulta. Stock público excluye reservas; stock del panel de ventas representa unidades físicas.',responseSchema:{type:'object',properties:{...Object.fromEntries(['content','contact','seo','store','security'].map(k=>[k,ref(k)])),...Object.fromEntries(Object.keys(collections).map(k=>[k,{type:'array',items:ref(k)}])),users:{type:'array',items:ref('User')},orders:{type:'array',items:ref('Order')},weeklySales:{type:'array',items:{type:'integer'}}}}});
spec.paths['/bootstrap'].get.description += ' Incluye los últimos 100 pedidos y orderSummary calculado sobre todo el historial. Las ventas se asignan a la fecha de aprobación del pago, en America/Bogota.';
spec.paths['/bootstrap'].get.responses['200'].content['application/json'].schema.properties.store = { oneOf: [ref('store'),ref('PublicStore')] };
spec.paths['/bootstrap'].get.responses['200'].content['application/json'].schema.properties.orderSummary = { type:['object','null'], properties: Object.fromEntries(['total','monthTotal','monthCount','weekCount','toShipCount','pickup'].map((k)=>[k,{type:'integer'}])) };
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
for(const key of Object.keys(settingSchemas))add(`/${key}`,'put',`Guardar ${key}`,{security:session,description:['store','security'].includes(key)?'Solo admin. La configuración del pago se controla desde el servidor.':'Roles admin y contenido.',requestSchema:ref(key),responseSchema:ref(key)});
add('/orders','post','Crear pedido y reservar unidades',{status:201,requestSchema:ref('OrderInput'),responseSchema:{type:'object',properties:{order:ref('Order'),checkoutUrl:{type:'string'},accessToken:{type:'string'}}},description:'Calcula precios y envío desde la BD. Agrega líneas repetidas. Reserva 30 minutos por defecto. Falta de stock:409. No descuenta stock físico hasta aprobar. En modo disabled:503.'});
spec.paths['/orders'].post.description += ' consent incluye termsVersion y dataVersion vigentes; si cambiaron devuelve409 LEGAL_CHANGED. Las aceptaciones se exigen cuando el documento tiene required=true.';
add('/orders','get','Historial paginado',{security:session,description:'Roles admin, ventas y consulta.',parameters:[{name:'limit',in:'query',schema:{type:'integer',minimum:1,maximum:200,default:100}},{name:'offset',in:'query',schema:{type:'integer',minimum:0,default:0}}],responseSchema:{type:'object',properties:{items:{type:'array',items:ref('Order')},limit:{type:'integer'},offset:{type:'integer'}}}});
spec.paths['/orders'].get.parameters.push({ name:'q',in:'query',schema:{type:'string',maxLength:200},description:'Búsqueda literal por referencia o cliente.' },...Object.entries({range:['todo','hoy','7','30'],pay:['todos','pendiente','aprobado','rechazado','anulado','error'],ship:['todos','pendiente','en-preparacion','enviado','listo','entregado','cancelado']}).map(([name,values])=>({name,in:'query',schema:{type:'string',enum:values}})));
spec.paths['/orders'].get.responses['200'].content['application/json'].schema.properties.total = {type:'integer',description:'Total con los filtros aplicados, independiente de la página.'};
add('/orders/{ref}','get','Consultar pedido privado',{security:[{orderAccess:[]},{session:[]}],description:'Token de su comprador o sesión admin/ventas/consulta. Sin autorización devuelve404.',responseSchema:ref('Order')});
add('/orders/{ref}/payments/local','post','Resolver un pago local de prueba',{security:[{orderAccess:[]}],description:'Solo desarrollo/test con PAYMENT_MODE=local. Exige token del comprador. Aprobar repetidamente es idempotente. Estado final distinto:409. Descuenta inventario y encola correo en una transacción. No es un webhook de una pasarela real.',requestSchema:{type:'object',required:['status'],properties:{status:{enum:['aprobado','pendiente','rechazado','anulado','error']},method:{enum:['Tarjeta','PSE','Billetera digital']}}},responseSchema:ref('Order')});
add('/orders/{id}/shipping','patch','Actualizar entrega y notificar',{security:session,description:'Roles admin y ventas. Requiere pago aprobado. listo solo para sede; enviado solo para domicilio. Cambiar entrega no reembolsa ni repone inventario.',requestSchema:{type:'object',required:['status'],properties:{status:{enum:['pendiente','en-preparacion','enviado','listo','entregado','cancelado']}}},responseSchema:ref('Order')});
spec.paths['/orders/{id}/shipping'].patch.description += ' Flujo: pendiente → en-preparacion → enviado/listo → entregado; cancelado es terminal. Repetir el estado es idempotente; retrocesos y saltos inválidos devuelven409.';
add('/users','get','Listar usuarios',{security:session,description:'Solo admin.',responseSchema:{type:'array',items:ref('User')}});
for(const url of ['/users','/users/invite'])add(url,'post','Invitar usuario por correo',{security:session,status:201,description:'Solo admin. No permite asignar owner ni contraseña por este endpoint.',requestSchema:{type:'object',required:['name','email','role'],properties:{name:{type:'string'},email:{type:'string',format:'email'},role:{enum:['admin','contenido','ventas','consulta']}}},responseSchema:ref('User')});
add('/users/{id}','put','Actualizar usuario',{security:session,requestSchema:ref('User'),responseSchema:ref('User'),description:'Solo admin. Protege titular, administrador actual y último administrador activo. Desactivar, cambiar correo o rol revoca sesiones.'});
add('/users/{id}','delete','Revocar usuario',{security:session,status:204,description:'Solo admin. Protege titular, usuario actual y último administrador activo.'});
add('/uploads','post','Subir imagen',{security:session,status:201,description:'Roles admin, contenido y ventas. Máximo5MB por defecto. Verifica bytes reales, limita dimensiones y convierte a WebP sin metadatos. URL pública en /uploads/images/.',contentType:'multipart/form-data',requestSchema:{type:'object',required:['file'],properties:{file:{type:'string',format:'binary'}}},responseSchema:{type:'object',properties:{url:{type:'string'}}}});
await fs.mkdir(new URL('../docs/',import.meta.url),{recursive:true});
await fs.writeFile(new URL('../docs/openapi.json',import.meta.url),JSON.stringify(spec,null,2)+'\n');
console.log(`OpenAPI generado: ${Object.keys(spec.paths).length} rutas.`);
