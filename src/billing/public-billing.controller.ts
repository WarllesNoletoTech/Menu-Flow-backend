import { Controller, Get, Header } from "@nestjs/common";
import { BillingService } from "./billing.service";

@Controller("public")
export class PublicBillingController {
  constructor(private readonly billing: BillingService) {}

  @Get("billing-plan")
  @Header("Cache-Control", "no-store")
  currentPlan() {
    return this.billing.publicDefaultPlan();
  }
}
