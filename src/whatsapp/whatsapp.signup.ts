/** Pure onboarding flow: IDs from the browser are untrusted until confirmed by Graph. */
export type SignupInput = { code: string; wabaId: string; phoneNumberId: string; pin?: string };
type Graph = (path: string, token: string, body?: unknown) => Promise<any>;
export class SignupError extends Error {}
const idPattern = /^\d{5,30}$/;
export function verifySignupToken(data: any, appId: string) {
  if (data?.is_valid !== true || String(data.app_id) !== appId || !Array.isArray(data.scopes) || !['whatsapp_business_management', 'whatsapp_business_messaging'].every(scope => data.scopes.includes(scope))) {
    throw new SignupError('O token não possui as permissões de WhatsApp necessárias ou pertence a outro aplicativo.');
  }
}
export async function verifySignupAssets(input: SignupInput, token: string, graph: Graph) {
  if (!idPattern.test(input.wabaId) || !idPattern.test(input.phoneNumberId)) throw new SignupError('Identificadores Meta inválidos.');
  let after = ''; let found = false;
  for (let page = 0; page < 10; page++) {
    const data = await graph(`${input.wabaId}/phone_numbers?fields=id&limit=100${after ? `&after=${encodeURIComponent(after)}` : ''}`, token);
    if (Array.isArray(data.data) && data.data.some((p: any) => p.id === input.phoneNumberId)) { found = true; break; }
    if (!data.paging?.next || typeof data.paging?.cursors?.after !== 'string' || data.paging.cursors.after === after) break;
    after = data.paging.cursors.after;
  }
  if (!found) throw new SignupError('O número selecionado não pertence à conta WhatsApp autorizada.');
  const phone = await graph(`${input.phoneNumberId}?fields=id,display_phone_number,is_on_biz_app,platform_type`, token);
  if (phone.id !== input.phoneNumberId || typeof phone.display_phone_number !== 'string' || !phone.display_phone_number || typeof phone.is_on_biz_app !== 'boolean') throw new SignupError('A Meta não confirmou os dados e o modo do número.');
  if (phone.is_on_biz_app && phone.platform_type !== 'CLOUD_API') throw new SignupError('A coexistência ainda não foi confirmada pela Meta. Conclua o fluxo no celular e tente novamente.');
  return { displayPhone: phone.display_phone_number as string, coexistence: phone.is_on_biz_app as boolean };
}
export async function activateSignup(input: SignupInput, token: string, graph: Graph, coexistence: boolean, alreadyConnected = false) {
  if (!coexistence && !alreadyConnected) {
    if (!/^\d{6}$/.test(input.pin || '')) throw new SignupError('Para conectar um número novo, informe um PIN de seis dígitos antes de abrir a Meta.');
    const registration = await graph(`${input.phoneNumberId}/register`, token, { messaging_product: 'whatsapp', pin: input.pin });
    if (registration.success !== true) throw new SignupError('A Meta não confirmou o registro do número.');
  }
  const subscription = await graph(`${input.wabaId}/subscribed_apps`, token, {});
  if (subscription.success !== true) throw new SignupError('A Meta não confirmou a assinatura dos webhooks.');
}
