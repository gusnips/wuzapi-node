import { WuzapiConfig, RequestOptions } from "./types/common.js";
import { AdminModule } from "./modules/admin.js";
import { SessionModule } from "./modules/session.js";
import { UserModule } from "./modules/user.js";
import { ChatModule } from "./modules/chat.js";
import { GroupModule } from "./modules/group.js";
import { WebhookModule } from "./modules/webhook.js";
import { NewsletterModule } from "./modules/newsletter.js";
import { StatusModule } from "./modules/status.js";
import { CallModule } from "./modules/call.js";
import { SystemModule } from "./modules/system.js";
import { GuardModule } from "./modules/guard.js";

export class WuzapiClient {
  public readonly admin: AdminModule;
  public readonly session: SessionModule;
  public readonly user: UserModule;
  public readonly chat: ChatModule;
  public readonly group: GroupModule;
  public readonly webhook: WebhookModule;
  public readonly newsletter: NewsletterModule;
  public readonly status: StatusModule;
  public readonly call: CallModule;
  public readonly system: SystemModule;
  /** The guard's own routes. They only answer when `apiUrl` is the guard, not WuzAPI itself. */
  public readonly guard: GuardModule;

  // Legacy aliases for convenience
  public readonly users: UserModule;
  public readonly message: ChatModule;

  constructor(config: WuzapiConfig) {
    // Initialize all modules with the same config
    this.admin = new AdminModule(config);
    this.session = new SessionModule(config);
    this.user = new UserModule(config);
    this.chat = new ChatModule(config);
    this.group = new GroupModule(config);
    this.webhook = new WebhookModule(config);
    this.newsletter = new NewsletterModule(config);
    this.status = new StatusModule(config);
    this.call = new CallModule(config);
    this.system = new SystemModule(config);
    this.guard = new GuardModule(config);

    // Legacy aliases
    this.users = this.user;
    this.message = this.chat;
  }

  /**
   * Test connection to the API
   */
  async ping(options?: RequestOptions): Promise<boolean> {
    try {
      await this.session.getStatus(options);
      return true;
    } catch {
      return false;
    }
  }
}
