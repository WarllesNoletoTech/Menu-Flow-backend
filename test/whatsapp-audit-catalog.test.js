// Matriz determinística de catálogo e carrinho. Cada afirmação usa os dados da loja do caso.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {catalogMentions,exactCatalogMatches} = require('../dist/whatsapp/whatsapp-catalog-grounding');
const {exactCartEdit,applyCartEdit} = require('../dist/whatsapp/whatsapp-cart-edit');
const {parseAiItems} = require('../dist/whatsapp/whatsapp-ai.logic');
const {selectBurst} = require('../dist/whatsapp/whatsapp-turn-context');
const {orderAuthorization} = require('../dist/whatsapp/whatsapp-quality');
const segments=[
 ['pizzaria','Portuguesa','Calabresa','Cebola'],['padaria','Pão de queijo','Pão francês','Manteiga'],
 ['açaí','Açaí 500ml','Açaí 300ml','Granola'],['sorveteria','Casquinha de baunilha','Copo de chocolate','Calda'],
 ['hamburgueria','X-Tudo','X-Salada','Bacon'],['distribuidora','Suco de uva','Água mineral','Gelo'],
 ['espetaria','Espeto de frango','Espeto de carne','Farofa'],['marmitaria','Executivo de frango','Executivo de peixe','Feijão'],
 ['cafeteria','Café coado','Cappuccino','Leite'],['confeitaria','Fatia de cenoura','Fatia de limão','Cobertura'],
 ['creperia','Crepe de queijo','Crepe de cogumelo','Tomate'],['vegetariano','Faláfel','Quibe de abóbora','Homus'],
 ['pastelaria','Pastel de palmito','Pastel de queijo','Orégano'],['japonês','Temaki de salmão','Temaki de atum','Cebolinha'],
 ['tapiocaria','Tapioca de coco','Tapioca de banana','Canela']
];
const id = n => n.toString(16).padStart(24,'0');
for(const [shop,[segment,name,other,addon]] of segments.entries()){
 const product=(n,nome)=>({id:id(20*shop+n),name:nome,description:'',priceCents:500+17*shop+n,category:segment,groups:[]});
 const a=product(1,name),b=product(2,other), catalogue=[a,b],cart=[{productId:a.id,quantity:1,addons:[]}];
 const mentions=text=>exactCatalogMatches(catalogMentions(text),catalogue);
 const edit=(text,items=cart,products=catalogue)=>exactCartEdit(text,items,products);
 const single=(text,purpose,qty)=>{const hits=mentions(text);assert.equal(hits.length,1);assert.equal(hits[0].product.id,a.id);assert.equal(hits[0].mention.purpose,purpose);assert.equal(hits[0].mention.quantity,qty);};
 const group={id:id(20*shop+3),name:'Complementos',min:0,max:1,mode:'SUM',addons:[{id:id(20*shop+4),name:addon,priceCents:130}]};
 const equipped={...a,groups:[group]},configured=[{...cart[0],addons:[{groupId:group.id,addonId:group.addons[0].id}]}];
 const scenario=(label,run)=>test(segment+' — '+label,run);
 scenario('consulta informal de preço de '+name,()=>single('Qnt tá a '+name+'?','information',1));
 scenario('quantidade em palavras de '+name,()=>single('Manda duas '+name,'purchase',2));
 scenario('quantidade explícita e saudação de '+name,()=>single('Oi, qro 3 '+name+' pfv','purchase',3));
 scenario('consulta de disponibilidade de '+name,()=>single('Vcs tem '+name+'?','information',1));
 scenario('referência isolada ao item '+name,()=>single(name,'reference',1));
 scenario('pergunta sobre comprar '+name+' não autoriza pedido',()=>{single('Pode mandar '+name+'?','information',1);assert.equal(orderAuthorization('Pode mandar '+name+'?'),false);});
 scenario('negação da compra de '+name,()=>assert.equal(mentions('N quero mais '+name+' não').length,0));
 scenario('dois itens na mesma fala exigem interpretação conjunta',()=>assert.equal(mentions('Quero '+name+' e '+other).length,0));
 scenario('preço de produto ausente não usa semelhante',()=>assert.equal(mentions('quanto custa '+name+' especial triplo?').length,0));
 scenario('apelido ambíguo não escolhe entre homônimos',()=>assert.equal(exactCatalogMatches(catalogMentions(name),[a,{...b,name}]).length,2));
 scenario('troca explícita de '+name+' por '+other,()=>assert.equal(edit('Troca '+name+' por '+other).replacement.productId,b.id));
 scenario('negação coloquial remove '+name,()=>assert.deepEqual(edit('N quero mais '+name+' não'),{index:0,replacement:null}));
 scenario('não escolhe linha repetida de '+name,()=>assert.equal(edit('Tira '+name,[...cart,...cart]),null));
 scenario('mantém personalização quando a troca perderia a observação',()=>assert.equal(edit('Troca '+name+' por '+other,[{...cart[0],observation:'separado'}]),null));
 scenario('retira só o adicional '+addon,()=>assert.deepEqual(edit('Tira '+addon,configured,[equipped]).replacement.addons,[]));
 scenario('protege adicional obrigatório '+addon,()=>assert.equal(edit('Tira '+addon,configured,[{...a,groups:[{...group,min:1}]}]),null));
 scenario('item removido do catálogo exige nova escolha',()=>assert.equal(parseAiItems(cart,[b]),null));
 scenario('revalida alterações contra a loja atual',()=>assert.equal(applyCartEdit(cart,catalogue,{index:0,replacement:{...cart[0],productId:id(10001)}}),null));
 scenario('expõe quantidade inválida antes de criar pedido',()=>assert.equal(parseAiItems([{...cart[0],quantity:21}],catalogue),null));
 scenario('fragmentos de '+name+' e '+addon+' preservam ordem e limite',()=>{
   const rows=['Quero '+name, 'com '+addon].map((text,i)=>({text,key:String(i),direction:'IN',incomingKind:'text',status:'pending',createdAt:new Date(10000+i*400),sentAt:new Date(10000)}));
   const plan=selectBurst(rows,1500,12000);assert.equal(plan.wait,false);assert.deepEqual(plan.rows.map(x=>x.key),['0','1']);
 });
}
