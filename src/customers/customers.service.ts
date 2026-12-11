import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model } from 'mongoose';
import { User, UserDocument } from '../common/schemas';
import { Role } from '../common/roles';
import { AddressInput, customerAddressKey, normalizeCustomerAddress } from './customer-address';

export type { AddressInput } from './customer-address';
@Injectable()
export class CustomersService {
  constructor(@InjectModel(User.name) private readonly users: Model<UserDocument>) {}
  private customer(id: string) { return this.users.findOne({ _id: id, role: Role.CUSTOMER, active: true, deletedAt: null }); }
  async profile(id: string) { const user = await this.customer(id).lean(); if (!user) throw new NotFoundException('Customer not found'); return { id: user._id.toString(), name: user.name, email: user.email, phone: user.phone, addresses: user.addresses ?? [] }; }
  async updateProfile(id: string, input: { name?: string; phone?: string }) { const user = await this.users.findOneAndUpdate({ _id: id, role: Role.CUSTOMER, active: true, deletedAt: null }, input, { new: true }).lean(); if (!user) throw new NotFoundException('Customer not found'); return this.profile(id); }

  async addAddress(id: string, input: AddressInput) {
    const clean = normalizeCustomerAddress(input, true) as AddressInput;
    return this.users.db.transaction(async session => {
      const user = await this.addressOwner(id, session);
      const key = customerAddressKey(clean);
      let index = user.addresses.findIndex(address => customerAddressKey(address) === key);
      if (index >= 0) Object.assign(user.addresses[index], clean);
      else {
        user.addresses.push({ ...clean, primary: clean.primary ?? user.addresses.length === 0 });
        index = user.addresses.length - 1;
      }
      this.ensurePrimary(user, clean.primary ? index : undefined);
      await user.save({ session });
      return user.toObject().addresses;
    });
  }

  async updateAddress(id: string, addressId: string, input: Partial<AddressInput>) {
    const clean = normalizeCustomerAddress(input, false);
    return this.users.db.transaction(async session => {
      const user = await this.addressOwner(id, session);
      const index = user.addresses.findIndex(address => this.addressId(address) === addressId);
      if (index < 0) throw new NotFoundException('Address not found');
      const candidate = { ...user.toObject().addresses[index], ...clean };
      const key = customerAddressKey(candidate);
      if (user.addresses.some((address, i) => i !== index && customerAddressKey(address) === key))
        throw new ConflictException('Este endereço já está salvo na sua conta.');
      Object.assign(user.addresses[index], clean);
      this.ensurePrimary(user, clean.primary ? index : undefined);
      await user.save({ session });
      return user.toObject().addresses;
    });
  }

  async removeAddress(id: string, addressId: string) {
    return this.users.db.transaction(async session => {
      const user = await this.addressOwner(id, session);
      const index = user.addresses.findIndex(address => this.addressId(address) === addressId);
      if (index < 0) throw new NotFoundException('Address not found');
      user.addresses.splice(index, 1);
      this.ensurePrimary(user);
      await user.save({ session });
      return user.toObject().addresses;
    });
  }

  // The order owns this transaction. The contact phone and merchant CRM never
  // select a user, and a failed checkout cannot leave a saved address behind.
  async saveCheckoutAddress(id: string, snapshot: Record<string, string>, session: ClientSession) {
    const clean = normalizeCustomerAddress({
      label: 'Endereço de entrega', street: snapshot.street, number: snapshot.number,
      neighborhood: snapshot.neighborhood, city: snapshot.city, state: snapshot.state,
      zipCode: snapshot.zipCode, complement: snapshot.complement, reference: snapshot.reference,
    }, true) as AddressInput;
    const user = await this.addressOwner(id, session);
    const key = customerAddressKey(clean);
    const existing = user.addresses.find(address => customerAddressKey(address) === key);
    if (existing) {
      if (clean.reference) existing.reference = clean.reference;
    } else user.addresses.push({ ...clean, primary: user.addresses.length === 0 });
    this.ensurePrimary(user);
    await user.save({ session });
  }

  private async addressOwner(id: string, session: ClientSession) {
    const user = await this.customer(id).session(session);
    if (!user) throw new NotFoundException('Customer not found');
    return user;
  }

  private addressId(address: unknown) {
    return (address as { _id?: { toString(): string } })._id?.toString();
  }

  private ensurePrimary(user: UserDocument, preferred?: number) {
    const current = user.addresses.findIndex(address => address.primary);
    const index = preferred ?? (current >= 0 ? current : 0);
    user.addresses.forEach((address, i) => { address.primary = i === index; });
  }
}
