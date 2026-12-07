export type StockItem = {productId?: unknown; quantity: number; addons?: unknown[]};
export type StockRecipe = {productId: unknown; lines: {ingredientId: unknown; quantity: number}[]};
export type StockIngredient = {_id: unknown; quantity: number; packageQuantity: number; packageCostCents: number};
export type StockLine = {ingredientId: string; quantity: number; costCents: number};
function integer(n:number, min=0, max=Number.MAX_SAFE_INTEGER) { return Number.isSafeInteger(n)&&n>=min&&n<=max; }
export function planStock(items:StockItem[], recipes:StockRecipe[], ingredients:StockIngredient[]) {
  if (!items.length) throw new Error('Pedido sem itens.');
  const recipeMap=new Map(recipes.map(r=>[String(r.productId),r.lines]));
  const stock=new Map(ingredients.map(i=>[String(i._id),i]));
  const quantities=new Map<string,number>();
  for(const item of items) {
    if(!integer(item.quantity,1,1000000)) throw new Error('Quantidade de venda inválida.');
    const lines=item.productId==null?undefined:recipeMap.get(String(item.productId));
    if(!lines||!lines.length) throw new Error('Produto sem ficha técnica.');
    for(const l of lines) {
      const id=String(l.ingredientId), q=(quantities.get(id)??0)+l.quantity*item.quantity;
      if(!integer(l.quantity,1,1000000)||!integer(q,1,1000000000)) throw new Error('Quantidade de insumo inválida.');
      quantities.set(id,q);
    }
  }
  if(quantities.size>500) throw new Error('Pedido excede o limite de insumos.');
  const lines:StockLine[]=[];
  for(const [ingredientId,quantity] of quantities) {
    const i=stock.get(ingredientId);
    if(!i||!integer(i.quantity)||i.quantity<quantity) throw new Error('Saldo insuficiente ou insumo ausente.');
    if(!integer(i.packageQuantity,1)||!integer(i.packageCostCents)) throw new Error('Custo de insumo inválido.');
    const costCents=Math.round(quantity/i.packageQuantity*i.packageCostCents);
    if(!integer(costCents)) throw new Error('Custo calculado inválido.');
    lines.push({ingredientId,quantity,costCents});
  }
  const costCents=lines.reduce((n,l)=>n+l.costCents,0);
  if(!integer(costCents)) throw new Error('Custo total inválido.');
  return {lines,costCents,hasAddons:items.some(i=>!!i.addons?.length)};
}
export function weightedPurchase(quantity:number,packageQuantity:number,packageCostCents:number,received:number,costCents:number) {
  if(!integer(quantity,0,1000000000)||!integer(packageQuantity,1)||!integer(packageCostCents)||!integer(received,1,1000000000)||!integer(costCents,0,100000000)||quantity+received>1000000000) throw new Error('Compra inválida.');
  const total=Math.round(quantity/packageQuantity*packageCostCents)+costCents;
  if(!integer(total)) throw new Error('Custo total inválido.');
  return {quantity:quantity+received,packageQuantity:quantity+received,packageCostCents:total};
}
export function stockProjection(rows:{dueDay:string;amountCents:number}[],today:string) {
  const total=rows.reduce((n,r)=>n+r.amountCents,0);
  return {totalCents:total,overdueCents:rows.filter(r=>r.dueDay<today).reduce((n,r)=>n+r.amountCents,0),rows};
}
// Convert purchase inputs to the integer base units stored in the inventory.
export function baseQuantity(value:number,sourceUnit:string,baseUnit:string){
 if(!Number.isFinite(value)||value<=0)throw new Error('Quantidade inválida.');
 const multiplier=sourceUnit===baseUnit?1:sourceUnit==='kg'&&baseUnit==='g'?1000:sourceUnit==='l'&&baseUnit==='ml'?1000:0;
 const converted=value*multiplier,rounded=Math.round(converted);
 if(!multiplier||Math.abs(converted-rounded)>1e-7||!integer(rounded,1,1000000000))throw new Error('Unidade ou precisão incompatível.');
 return rounded;
}
