export type LoyaltyMode='POINTS'|'CASHBACK';
// Rate = integer points per real, or cashback percent (integer). Round down per order.
export function loyaltyEarn(netCents:number,mode:LoyaltyMode,rate:number){
 if(!Number.isSafeInteger(netCents)||netCents<0||!Number.isSafeInteger(rate)||rate<1||rate>100||(mode!=='POINTS'&&mode!=='CASHBACK'))throw new Error('Regra de fidelidade inválida.');
 const result=Math.floor(netCents*rate/100);if(!Number.isSafeInteger(result))throw new Error('Valor de benefício inválido.');return result;
}
export function loyaltyBalance(earned:number,spent:number){if(!Number.isSafeInteger(earned)||!Number.isSafeInteger(spent)||earned<0||spent<0)throw new Error('Saldo inválido.');return earned-spent;}
