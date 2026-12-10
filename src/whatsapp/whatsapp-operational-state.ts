/** RC10.0: authoritative classification of outstanding commercial decisions.
 * A classification is not permission to commit: the service and worker still validate it. */
type Prompt = {promptKey?:string};
export type OperationalState = {stage?:string;pendingKey?:string;operationProposal?:Prompt;cartEditProposal?:Prompt;agentProposal?:Prompt;quote?:Prompt;reviewingCart?:boolean;pendingLine?:unknown};
export type PendingDecision = {kind:'ORDER_IN_FLIGHT'}|{kind:'DRAFT_PROPOSAL'|'CART_EDIT'|'ADDON_PROPOSAL'|'ORDER_CONFIRMATION';promptKey:string|null}|{kind:'NONE'};
export function pendingDecision(d:OperationalState|undefined):PendingDecision {
 if(d?.pendingKey)return {kind:'ORDER_IN_FLIGHT'};
 if(d?.operationProposal)return {kind:'DRAFT_PROPOSAL',promptKey:d.operationProposal.promptKey||null};
 if(d?.cartEditProposal)return {kind:'CART_EDIT',promptKey:d.cartEditProposal.promptKey||null};
 if(d?.agentProposal&&d.pendingLine&&d.stage==='choice')return {kind:'ADDON_PROPOSAL',promptKey:d.agentProposal.promptKey||null};
 if(d?.stage==='confirm'&&d.quote&&!d.reviewingCart&&!d.pendingLine)return {kind:'ORDER_CONFIRMATION',promptKey:d.quote.promptKey||null};
 return {kind:'NONE'};
}
export function confirmationDecision(d:OperationalState|undefined){const decision=pendingDecision(d);return 'promptKey' in decision?decision:undefined;}
export const operationalCoreEnabled=()=>process.env.WHATSAPP_AI_OPERATIONAL_CORE!=='false';
