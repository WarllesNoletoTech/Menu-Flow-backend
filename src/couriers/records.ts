import { Types } from 'mongoose';
import { CourierProfile, Stage } from './policy';
import type { OperationalState } from '../restaurants/ifood-logistics-operational-policy';

type Id = Types.ObjectId;
export interface Job {
  _id: Id;
  restaurantId: Id;
  number: string;
  source: string;
  stage: Stage;
  version: number;
  neighborhood: string;
  fee: number;
  readyConfirmed?:boolean;
  ready: Date;
  driver?: Id;
  driverName?: string;
  price?: number;
  daily?: number;
  pay?: CourierProfile['pay'];
  manual?: number;
  code?: boolean;
  failures?: number;
  retryAt?: Date;
  delayAt?: Date;
  late?: boolean;
  assigned?: Date;
  picked?: Date;
  closed?: Date;
  error?: string;
  issue?: string;
  logistics?:OperationalState;
  test?:boolean;
}
export interface Entry {
  _id: Id;
  restaurantId: Id;
  driver: Id;
  name: string;
  job: Id;
  number: string;
  key: string;
  type: 'DAILY' | 'RIDE';
  amount: number;
  at: Date;
  paidAt?: Date;
  paidBy?: Id;
}
export interface Event {
  _id: Id;
  restaurantId: Id;
  actor: string;
  target: Id;
  from: string;
  to: string;
  action: string;
  at: Date;
  text: string;
  users: string[];
  merchant: boolean;
  due?: Date;
  attempts?: number;
}
export type Actor = { sub: string; restaurantId: string; employeePosition?: string; role: string };
