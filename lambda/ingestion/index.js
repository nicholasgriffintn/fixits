"use strict";

const crypto = require("crypto");
const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, PutCommand } = require("@aws-sdk/lib-dynamodb");

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const EVENTS_TABLE = process.env.EVENTS_TABLE;
const WEBHOOK_SECRET = process.env.GITHUB_WEBHOOK_SECRET || "";

exports.handler = async (event) => {
  try {
    if (!EVENTS_TABLE) {
      throw new Error("EVENTS_TABLE env variable is not configured.");
    }

    const rawBody = event.body || "{}";
    validateSignature(event.headers || {}, rawBody);

    const payload = JSON.parse(rawBody);
    const eventId =
      event.headers?.["x-github-delivery"] ||
      event.headers?.["X-GitHub-Delivery"] ||
      payload?.delivery_id ||
      crypto.randomUUID();

    const timestamp = determineTimestamp(payload);
    const fixitId = deriveFixitId(timestamp);

    const user =
      payload?.sender?.login ||
      payload?.pull_request?.user?.login ||
      payload?.issue?.user?.login ||
      payload?.pusher?.name ||
      "unknown";

    const labels = collectLabels(payload);
    const severity = parseSeverity(labels);
    const storyPoints = parseStoryPoints(labels);
    const points = inferPoints(payload, {
      labels,
      severity,
      storyPoints,
    });

    const item = {
      eventId,
      fixitId,
      user,
      points,
      timestamp,
      labels,
      severity,
      storyPoints,
      rawPayload: rawBody,
    };

    await dynamo.send(
      new PutCommand({
        TableName: EVENTS_TABLE,
        Item: item,
        ConditionExpression: "attribute_not_exists(eventId)",
      })
    );

    return {
      statusCode: 202,
      body: JSON.stringify({
        message: "Event accepted",
        eventId,
        fixitId,
        user,
        points,
        severity,
        storyPoints,
        labels,
      }),
    };
  } catch (error) {
    if (error.name === "ConditionalCheckFailedException") {
      return {
        statusCode: 200,
        body: JSON.stringify({ message: "Duplicate event ignored" }),
      };
    }

    console.error("Ingestion failure", error);
    return {
      statusCode:
        error.statusCode && Number.isInteger(error.statusCode)
          ? error.statusCode
          : 500,
      body: JSON.stringify({ error: error.message }),
    };
  }
};

function validateSignature(headers, rawBody) {
  if (!WEBHOOK_SECRET) {
    // Allow local testing without secret.
    return;
  }

  const signature =
    headers["x-hub-signature-256"] ||
    headers["X-Hub-Signature-256"] ||
    headers["x-hub-signature"] ||
    "";
  if (!signature) {
    const err = new Error("Missing GitHub signature header.");
    err.statusCode = 401;
    throw err;
  }

  const hmac = crypto
    .createHmac("sha256", WEBHOOK_SECRET)
    .update(rawBody, "utf8")
    .digest("hex");

  const expected = `sha256=${hmac}`;
  const signatureBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
  if (
    signatureBuffer.length !== expectedBuffer.length ||
    !crypto.timingSafeEqual(signatureBuffer, expectedBuffer)
  ) {
    const err = new Error("Invalid signature.");
    err.statusCode = 401;
    throw err;
  }
}

function collectLabels(payload) {
  const source =
    payload?.pull_request?.labels ||
    payload?.issue?.labels ||
    payload?.repository?.labels ||
    [];
  return source
    .map((label) => label?.name?.toLowerCase?.() || null)
    .filter(Boolean);
}

function parseSeverity(labels = []) {
  for (const label of labels) {
    const match = label.match(/severity[:\s-]?([a-z0-5]+)/i);
    if (match?.[1]) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

function parseStoryPoints(labels = []) {
  for (const label of labels) {
    const match = label.match(/(?:sp|story[\s-]*points?)[:\s-]?(\d+)/i);
    if (match?.[1]) {
      return Number(match[1]);
    }
  }
  return 0;
}

function inferPoints(payload, { labels = [], severity = null, storyPoints = 0 }) {
  if (payload?.pull_request) {
    if (payload.action === "closed" && payload.pull_request.merged) {
      return (
        5 + calculateLabelBonus(labels) + severityBonus(severity) + storyPoints
      );
    }
    if (payload.action === "opened") {
      return (
        2 + calculateLabelBonus(labels) + severityBonus(severity) + storyPoints
      );
    }
    return (
      3 + calculateLabelBonus(labels) + severityBonus(severity) + storyPoints
    );
  }

  if (payload?.issue) {
    if (payload.action === "closed") {
      return (
        2 + calculateLabelBonus(labels) + severityBonus(severity) + storyPoints
      );
    }
    return (
      1 + calculateLabelBonus(labels) + severityBonus(severity) + storyPoints
    );
  }

  if (payload?.workflow_run?.conclusion === "success") {
    return (
      2 + calculateLabelBonus(labels) + severityBonus(severity) + storyPoints
    );
  }

  return 1 + calculateLabelBonus(labels) + severityBonus(severity) + storyPoints;
}

function calculateLabelBonus(labels = []) {
  const labelPoints = {
    bug: 2,
    documentation: 1,
    enhancement: 1,
    "priority:p0": 6,
    "priority:p1": 4,
    "priority:p2": 2,
  };

  return labels.reduce((sum, label) => sum + (labelPoints[label] || 0), 0);
}

function severityBonus(severity) {
  if (!severity) {
    return 0;
  }
  const weights = {
    critical: 8,
    high: 5,
    medium: 3,
    low: 1,
    p0: 8,
    p1: 5,
    p2: 3,
    p3: 1,
  };
  return weights[severity] || 0;
}

function determineTimestamp(payload) {
  const possible = [
    payload?.action_timestamp,
    payload?.pull_request?.merged_at,
    payload?.pull_request?.closed_at,
    payload?.pull_request?.updated_at,
    payload?.issue?.closed_at,
    payload?.issue?.updated_at,
    payload?.workflow_run?.updated_at,
    payload?.head_commit?.timestamp,
    payload?.repository?.pushed_at,
  ];

  for (const value of possible) {
    const parsed = Date.parse(value || "");
    if (!Number.isNaN(parsed)) {
      return parsed;
    }
  }

  return Date.now();
}

function deriveFixitId(timestampMs) {
  const date = new Date(Number(timestampMs));
  const year = date.getUTCFullYear();
  const quarter = Math.floor(date.getUTCMonth() / 3) + 1;
  return `${year}-Q${quarter}`;
}
