// Main client
export { WuzapiClient } from "./wuzapi-client.js";

// Error classes
export { WuzapiError } from "./client.js";

// Linking a phone
export { Pairing, PairingError } from "./pairing.js";
export type {
  PairingAnswer,
  PairingOptions,
  PairingRequest,
  PairingStart,
  PairingState,
} from "./pairing.js";

// Webhooks: what wuzapi and the guard post to your app
export { verifyWebhook, WebhookSignatureError } from "./verify-webhook.js";
export type { VerifyWebhookInput } from "./verify-webhook.js";
export { APP_EVENTS, readEvent, readHistoryMessage } from "./read-event.js";
export type {
  AppEvent,
  AppEventData,
  AppEventType,
  ChatMessage,
  ChatMessageType,
  HistoryRow,
  NumberChange,
  NumberRef,
} from "./read-event.js";

// All types
export * from "./types/index.js";

// Individual modules (for advanced usage)
export { AdminModule } from "./modules/admin.js";
export { SessionModule } from "./modules/session.js";
export { UserModule } from "./modules/user.js";
export { ChatModule } from "./modules/chat.js";
export { GroupModule } from "./modules/group.js";
export { WebhookModule } from "./modules/webhook.js";
export { NewsletterModule } from "./modules/newsletter.js";
export { StatusModule } from "./modules/status.js";
export { CallModule } from "./modules/call.js";
export { SystemModule } from "./modules/system.js";
export { GuardModule, guardRefusal } from "./modules/guard.js";

// Default export
export { WuzapiClient as default } from "./wuzapi-client.js";
