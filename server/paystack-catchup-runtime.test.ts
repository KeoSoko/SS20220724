import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ events:[] as any[], payments:[] as any[], operations:[] as string[], providerPayment:null as any,
  invoiceStart:"", ledgerPayment:null as null | { createdAt: string; appearsAt: "preview" | "claim" | "dispatch" },
  verifyResponse:null as null | {status:number;data:any}, verifyThrows:false, cancelAfterClaim:false, nextDate:"2026-09-15T10:00:00.000Z", status:"paused" }));
const query = vi.hoisted(() => vi.fn(async (sql:string, values:any[] = []) => {
  state.operations.push(sql);
  if (sql.includes("SELECT s.*")) {
    const ledgerPayment = state.ledgerPayment;
    const exists = ledgerPayment && (ledgerPayment.appearsAt === "preview"
      || (ledgerPayment.appearsAt === "claim" && state.operations.includes("BEGIN"))
      || (ledgerPayment.appearsAt === "dispatch" && state.events.length > 0));
    const start = sql.includes("created_at>=LEAST(s.next_billing_date, $3::timestamp)") && values[2]
      ? Math.min(Date.parse(state.nextDate), Date.parse(values[2])) : Date.parse(state.nextDate);
    return {rows:[{id:354,user_id:385,plan_id:2,status:state.status,
    next_billing_date:new Date(state.nextDate),paystack_customer_code:"CUS_owner",subscription_code:"SUB_owner",
    customer_code:"CUS_owner",plan_code:"PLN_monthly",paystack_plan_code:"PLN_monthly",price:4900,currency:"ZAR",
    billing_period:"monthly",is_active:true,identity_count:1,pending_checkout:false,cancellation:state.cancelAfterClaim && state.events.length > 0,
    period_payment:state.payments.length > 0 || !!(exists && Date.parse(ledgerPayment.createdAt) >= start),
    subscription_expires_at:null}]};
  }
  if(sql.includes("admin_paystack_collection_hold")) return {rows:[{id:2,event_data:{invoiceCode:"INV_test",operator:"test",ticket:"test"}}]};
  if(sql.includes("SELECT a.event_data")) return {rows:state.payments.length && state.events[0]?.processed ? state.events : []};
  if(sql.includes("event_data=event_data ||")) {
    const event=state.events[0];
    if(!event || event.processed || event.event_data.dispatchState !== (values[4] ?? "claimed")) return {rows:[]};
    Object.assign(event.event_data,JSON.parse(values[3]));event.processed=sql.includes("processed=true");
    return {rows:[{id:event.id}]};
  }
  if(sql.includes("dispatchState'='unsent'")) return {rows:state.events.filter(e=>e.event_data.dispatchState==="unsent")};
  if(sql.includes("FROM payment_transactions")) return {rows:state.payments};
  if(sql.includes("FROM billing_events")) return {rows:state.events};
  if(sql.includes("INSERT INTO billing_events") && !sql.includes("admin_paystack_catchup_settled")) {
    // Simulate JSONB's canonical ordering, not JS insertion ordering.
    const data=JSON.parse(values[2]);
    data.intent=Object.fromEntries(Object.entries(data.intent).reverse());
    state.events.push({id:1,user_id:385,event_data:data,processed:false}); return {rows:[]};
  }
  if(sql.includes("INSERT INTO payment_transactions")) {
    state.payments.push({user_id:values[0],subscription_id:values[1],amount:values[2],currency:values[3]}); return {rows:[{id:1}]};
  }
  if(sql.includes("UPDATE user_subscriptions")) {state.status="active";state.nextDate=values[0];}
  if(sql.includes("UPDATE billing_events")) state.events[0].processed=true;
  return {rows:[]};
}));
vi.mock("./db",()=>({pool:{query,connect:vi.fn(async()=>({query,release:vi.fn()}))}}));
vi.mock("./paystack-billing-schema",()=>({requirePaystackBillingSchema:vi.fn(async()=>undefined)}));
vi.mock("./billing-owner",()=>({resolveBillingOwner:vi.fn(async()=>({state:"resolved",billingOwnerUserId:385,canManageBilling:true}))}));
import { catchupRuntime } from "./paystack-catchup-runtime";
const input={userId:385,subscriptionId:354,invoiceCode:"INV_test"};
const env={...process.env};

beforeEach(()=>{
  vi.useFakeTimers();vi.setSystemTime(new Date("2026-09-17T12:00:00Z"));
  state.verifyResponse=null;state.verifyThrows=false;state.cancelAfterClaim=false;
  state.events=[];state.payments=[];state.operations=[];state.providerPayment=null;
  state.nextDate="2026-09-15T10:00:00.000Z";state.status="paused";
  state.invoiceStart=state.nextDate;state.ledgerPayment=null;
  process.env.PAYSTACK_ADMIN_CATCHUP_ENABLED="true";process.env.PAYSTACK_ADMIN_CATCHUP_USER_IDS="385";
  process.env.PAYSTACK_SECRET_KEY="sk_test_fake";process.env.NODE_ENV="test";
  vi.stubGlobal("fetch",vi.fn(async(url:string,options:any)=>{
    state.operations.push(`FETCH ${options.method} ${url}`);
    let data:any;let status=200;
    if(url.includes("/subscription/")) data={status:true,data:{id:20,domain:"test",subscription_code:"SUB_owner",amount:4900,status:"attention",
      customer:{id:10,email:"owner@example.com",customer_code:"CUS_owner"},plan:{plan_code:"PLN_monthly",currency:"ZAR",interval:"monthly"},
      authorization:{authorization_code:"AUTH_new",reusable:true,channel:"card"},next_payment_date:"2026-10-15T10:00:00.000Z",
      most_recent_invoice:{domain:"test",customer:10,subscription:20,invoice_code:"INV_test",paid:0,status:"failed",amount:4900,
        period_start:state.invoiceStart,period_end:"2026-10-15T10:00:00.000Z"}}};
    else if(url.includes("/transaction/verify/")) {
      if(state.providerPayment)data={status:true,data:state.providerPayment};
      else if(state.verifyThrows) throw new Error("request timed out");
      else if(state.verifyResponse) ({status,data}=state.verifyResponse);
      else {status=400;data={status:false,message:"Transaction reference not found"};}
    } else if(url.includes("/transaction/charge_authorization")) {
      const body=JSON.parse(options.body);
      state.providerPayment={...body,domain:"test",status:"success",id:123,customer:{customer_code:"CUS_owner"},
        authorization:{authorization_code:body.authorization_code},paid_at:"2026-09-17T12:00:00.000Z"};
      data={status:true};
    } else data={status:true,data:[],meta:{total:0}};
    return new Response(JSON.stringify(data),{status});
  }));
});
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();process.env={...env};});
describe("catch-up production adapter (mocked provider/database)",()=>{
  it("commits a durable claim before a charge and atomically applies one payment despite JSONB key ordering",async()=>{
    const service=await catchupRuntime(input);const preview=await service.preview(input);
    expect(state.events).toHaveLength(0);
    await expect(service.execute(input,preview.confirmationToken,true,1)).resolves.toMatchObject({outcome:"payment_and_access_applied"});
    expect(typeof state.providerPayment.metadata).toBe("string");
    expect(JSON.parse(state.providerPayment.metadata)).toEqual({catchupInvoice:"INV_test",catchupSubscription:"SUB_owner",catchupUser:385});
    expect(state.providerPayment).not.toHaveProperty("plan");
    expect(state.payments).toHaveLength(1);expect(state.status).toBe("active");expect(state.nextDate).toBe("2026-10-15T10:00:00.000Z");
    const chargeIndex=state.operations.findIndex(value=>value.includes("FETCH POST"));
    expect(state.operations.slice(0,chargeIndex)).toContain("COMMIT");
    const replay=await service.preview(input);
    await expect(service.execute(input,replay.confirmationToken,true,1)).resolves.toMatchObject({outcome:"payment_and_access_applied"});
    expect(state.payments).toHaveLength(1);
    expect(state.operations.filter(value=>value.includes("FETCH POST"))).toHaveLength(1);
  });
  it.each(["claimed", "dispatched", undefined])("recovers a %s claim without recollecting",async dispatchState=>{
    const service=await catchupRuntime(input);
    const preview=await service.preview(input);
    const {intent}=JSON.parse(Buffer.from(preview.confirmationToken.split(".")[0],"base64url").toString());
    if (dispatchState === undefined) delete intent.paymentHistorySince; // Pre-boundary attempt.
    state.events.push({id:1,processed:false,event_data:{reference:intent.reference,intent,dispatchState}});
    const recovery=await service.preview(input);
    const result=await service.execute(input,recovery.confirmationToken,true,17);
    if(dispatchState==="claimed"){
      expect(result.outcome).toBe("no_charge_sent");
      expect(state.events[0]).toMatchObject({processed:true,event_data:{dispatchState:"unsent",resolvedBy:17,reason:"recovery"}});
    } else {
      expect(result.outcome).toBe("charge_result_unknown");
      expect(state.events[0].processed).toBe(false);
    }
    expect(state.operations.filter(value=>value.includes("FETCH POST"))).toHaveLength(0);
  });
  it.each(["preview", "claim", "dispatch"] as const)(
    "blocks an earlier local ledger payment at %s even when Paystack history is empty", async appearsAt => {
      state.invoiceStart = "2026-09-15T09:00:00.000Z";
      state.ledgerPayment = { createdAt: "2026-09-15T09:30:00.000Z", appearsAt };
      const service = await catchupRuntime(input);
      if (appearsAt === "preview") {
        await expect(service.preview(input)).rejects.toThrow("local_state_not_chargeable");
      } else {
        const preview = await service.preview(input);
        const execution = service.execute(input, preview.confirmationToken, true, 1);
        if (appearsAt === "claim") {
          await expect(execution).rejects.toThrow("local_state_changed_before_claim");
        } else {
          await expect(execution).resolves.toMatchObject({ outcome: "dispatch_not_authorized" });
          expect(state.events[0].event_data.dispatchState).toBe("claimed");
        }
      }
      if (appearsAt !== "dispatch") expect(state.events).toHaveLength(0);
      expect(state.operations.some(operation => operation.includes("FETCH POST"))).toBe(false);
    },
  );
  it("blocks dispatch if cancellation appears after the claim",async()=>{
    state.cancelAfterClaim=true;
    const service=await catchupRuntime(input);const preview=await service.preview(input);
    await expect(service.execute(input,preview.confirmationToken,true,1)).resolves.toMatchObject({outcome:"dispatch_not_authorized"});
    expect(state.operations.some(value=>value.includes("FETCH POST"))).toBe(false);
  });
  it("does not contact Paystack if the feature gate or owner allowlist is absent",async()=>{
    delete process.env.PAYSTACK_ADMIN_CATCHUP_ENABLED;
    await expect(catchupRuntime(input)).rejects.toThrow("catchup_feature_disabled");
    process.env.PAYSTACK_ADMIN_CATCHUP_ENABLED="true";process.env.PAYSTACK_ADMIN_CATCHUP_USER_IDS="99";
    await expect(catchupRuntime(input)).rejects.toThrow("catchup_feature_disabled");expect(fetch).not.toHaveBeenCalled();
  });
  it("rejects a test credential in production without attempting any provider request",async()=>{
    process.env.NODE_ENV="production";
    await expect(catchupRuntime(input)).rejects.toThrow("production_live_credential_required");expect(fetch).not.toHaveBeenCalled();
  });
  it("accepts the canonical live credential in production and evaluates provider evidence in live mode",async()=>{
    process.env.NODE_ENV="production";process.env.PAYSTACK_SECRET_KEY="sk_live_fake";
    const service=await catchupRuntime(input);
    await expect(service.preview(input)).rejects.toThrow("provider_mode_mismatch");
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("/subscription/"),expect.objectContaining({method:"GET"}));
  });
  it("accepts Paystack's exact not-found message with a trailing period",async()=>{
    state.verifyResponse={status:400,data:{status:false,message:"Transaction reference not found."}};
    const service=await catchupRuntime(input);
    await expect(service.preview(input)).resolves.toMatchObject({outcome:"ready_for_confirmation"});
  });
  it.each([
    ["authentication failure",401,{status:false,message:"Invalid key"}],
    ["rate limit",429,{status:false,message:"Too many requests"}],
    ["unknown 400 response",400,{status:false,message:"Reference unavailable"}],
    ["not-found message with successful API status",404,{status:true,message:"Transaction reference not found."}],
  ])("keeps %s blocked during reference verification",async(_label,status,data)=>{
    state.verifyResponse={status,data};
    const service=await catchupRuntime(input);
    await expect(service.preview(input)).rejects.toThrow("provider_reference_verification_unavailable");
  });
  it("keeps reference verification timeouts blocked",async()=>{
    state.verifyThrows=true;
    const service=await catchupRuntime(input);
    await expect(service.preview(input)).rejects.toThrow("request timed out");
  });
});
