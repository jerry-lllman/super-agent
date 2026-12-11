import type { Client, WSClient } from "@larksuiteoapi/node-sdk";
import type {
  ChannelDefinition,
  IncomingMessage,
  OutgoingMessage,
} from "./types";

interface FeishuConfig {
  appId: string;
  appSecret: string;
}

export class FeishuChannel implements ChannelDefinition {
  name = "feishu";
  description = "飞书 Bot 消息通道（长连接模式）";

  private config: FeishuConfig;
  private messageHandler?: (msg: IncomingMessage) => void;
  private wsClient?: WSClient;
  private larkClient?: Client;

  constructor(config: FeishuConfig) {
    this.config = config;
  }

  onMessage(handler: (msg: IncomingMessage) => void): void {
    this.messageHandler = handler;
  }

  async start(): Promise<void> {
    // 用飞书 SDK 的长连接模式
    const lark = await import("@larksuiteoapi/node-sdk");

    this.larkClient = new lark.Client({
      appId: this.config.appId,
      appSecret: this.config.appSecret,
    });

    const dispatcher = new lark.EventDispatcher({});

    dispatcher.register({
      "im.message.receive_v1": (data) => {
        if (data.message.message_type !== "text") return;

        const content = JSON.parse(data.message.content);
        let text = content.text || "";
        // 去掉 @Bot 的 mention 标记
        if (data.message.mentions) {
          for (const m of data.message.mentions) {
            text = text.replace(m.key, "").trim();
          }
        }

        if (text && this.messageHandler) {
          this.messageHandler({
            channelId: data.message.chat_id,
            senderId: data.sender.sender_id?.open_id || "unknown",
            senderName: data.sender.sender_id?.open_id || "unknown",
            text,
            raw: data,
          });
        }
      },
    });

    this.wsClient = new lark.WSClient({
      appId: this.config.appId,
      appSecret: this.config.appSecret,
      loggerLevel: lark.LoggerLevel.warn,
    });

    await this.wsClient.start({ eventDispatcher: dispatcher });
    console.log("    飞书长连接已建立（无需 ngrok）");
  }

  async stop(): Promise<void> {
    // close() 会同时停掉心跳与重连循环
    this.wsClient?.close();
    this.wsClient = undefined;
  }

  async send(message: OutgoingMessage): Promise<void> {
    if (!this.larkClient) {
      console.log(
        `    [feishu] 客户端未初始化，跳过发送: ${message.text.slice(0, 50)}`,
      );
      return;
    }

    try {
      await this.larkClient.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: message.channelId,
          msg_type: "text",
          content: JSON.stringify({ text: message.text }),
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`    [feishu] 发送失败: ${msg}`);
    }
  }
}
