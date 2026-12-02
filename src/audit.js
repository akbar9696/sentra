import {
  TopicCreateTransaction,
  TopicMessageSubmitTransaction,
} from "@hashgraph/sdk";
import { TESTNET } from "./config.js";

// ---------------------------------------------------------------------------
// HCS audit trail: every decision (and every executed trade) is published
// as a message on a Hedera Consensus Service topic, so anyone can verify
// the agent's reasoning and actions on HashScan. This is one of the
// prize's explicit "nice to have" items.
// ---------------------------------------------------------------------------

/** Create the audit topic once; returns the topic ID string. */
export async function createAuditTopic(client) {
  const tx = await new TopicCreateTransaction()
    .setTopicMemo("Sentra agent decisions — ETHGlobal Agentic Markets")
    .execute(client);
  const receipt = await tx.getReceipt(client);
  const topicId = receipt.topicId.toString();
  return {
    topicId,
    txId: tx.transactionId.toString(),
    hashscanUrl: TESTNET.hashscanTopic(topicId),
  };
}

/** Publish one decision record to the topic. Returns sequence number + tx link. */
export async function submitDecision(client, topicId, record) {
  const message = JSON.stringify({
    agent: "sentra",
    network: "hedera-testnet",
    ...record,
  });
  const tx = await new TopicMessageSubmitTransaction()
    .setTopicId(topicId)
    .setMessage(message)
    .execute(client);
  const receipt = await tx.getReceipt(client);
  return {
    txId: tx.transactionId.toString(),
    sequence: receipt.topicSequenceNumber?.toString() ?? null,
    hashscanUrl: TESTNET.hashscanTx(tx.transactionId.toString()),
  };
}
