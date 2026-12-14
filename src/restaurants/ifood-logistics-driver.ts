// The same eligibility check is used by the list, session creation and
// command execution. Explicit inclusive projection for select:false fields.
export const trialDriverFields = {
  name:1,phone:1,active:1,courier:1,courierJobs:1,
} as const;
type DriverLike={name?:string;phone?:string;active?:boolean;courier?:{whatsapp?:string}|null;courierJobs?:unknown[]};
export function trialDriverEligibility(driver?:DriverLike|null):{available:boolean;reason?:string;phone?:string}{
  if(!driver)return {available:false,reason:'Motoboy não encontrado nesta loja.'};
  if(driver.active!==true)return {available:false,reason:'Funcionário inativo.'};
  if(!driver.courier)return {available:false,reason:'Cadastro de entregador incompleto. Edite e salve os dados em Funcionários.'};
  if(!driver.name?.trim())return {available:false,reason:'Nome não informado.'};
  const phone=[driver.courier.whatsapp,driver.phone].map(v=>String(v??'').replace(/\D/g,'')).find(v=>/^\d{10,13}$/.test(v));
  if(!phone)return {available:false,reason:'Telefone ou WhatsApp inválido.'};
  if(driver.courierJobs?.length)return {available:false,reason:'Possui entrega em andamento.'};
  return {available:true,phone};
}
