import crypto from 'crypto';
import sql from 'mssql';

import { closeControlSqlServer, connectToControlSqlServer } from '../controlDb/sqlserver.js';

function newRunId() {
  return `run-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

function safeJson(value, fallback = null) {
  if (value == null) return fallback;
  try {
    return JSON.stringify(value);
  } catch {
    return fallback;
  }
}

export async function ensureWorkflowRunAuditTables(pool) {
  await pool.request().query(`
    IF OBJECT_ID(N'dbo.workflow_run_audit', N'U') IS NULL
    BEGIN
      CREATE TABLE dbo.workflow_run_audit (
        id NVARCHAR(64) NOT NULL PRIMARY KEY,
        tenant_id INT NOT NULL,
        owner_user_id INT NOT NULL,
        agent_id NVARCHAR(255) NULL,
        workflow_name NVARCHAR(512) NOT NULL,
        status NVARCHAR(32) NOT NULL,
        run_message NVARCHAR(MAX) NULL,
        started_at BIGINT NOT NULL,
        finished_at BIGINT NOT NULL,
        steps_json NVARCHAR(MAX) NULL,
        audit_raw_json NVARCHAR(MAX) NOT NULL,
        audit_consolidated_json NVARCHAR(MAX) NULL,
        created_at BIGINT NOT NULL DEFAULT DATEDIFF_BIG(MILLISECOND, '1970-01-01', SYSUTCDATETIME())
      );
      CREATE INDEX idx_workflow_run_audit_tenant
        ON dbo.workflow_run_audit (tenant_id, owner_user_id, finished_at DESC);
      CREATE INDEX idx_workflow_run_audit_agent
        ON dbo.workflow_run_audit (agent_id, finished_at DESC);
    END
  `);
}

/**
 * Persist a workflow run audit trail (best-effort — does not throw).
 * @returns {Promise<string|null>} saved run id
 */
export async function saveWorkflowRunAudit({
  tenantId,
  userId,
  agentId,
  workflowName,
  status,
  runMessage,
  startedAt,
  finishedAt,
  steps,
  auditTrail,
  auditTrailConsolidated,
}) {
  if (!tenantId || !userId || !Array.isArray(auditTrail) || auditTrail.length === 0) {
    return null;
  }

  const id = newRunId();
  const now = Date.now();
  const started = Number.isFinite(Number(startedAt)) ? Number(startedAt) : now;
  const finished = Number.isFinite(Number(finishedAt)) ? Number(finishedAt) : now;
  const runStatus = String(status || 'info').slice(0, 32);

  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureWorkflowRunAuditTables(pool);
    await pool
      .request()
      .input('id', sql.NVarChar(64), id)
      .input('tenantId', sql.Int, Number(tenantId))
      .input('ownerUserId', sql.Int, Number(userId))
      .input('agentId', sql.NVarChar(255), agentId ? String(agentId).slice(0, 255) : null)
      .input('workflowName', sql.NVarChar(512), String(workflowName || 'Untitled agent').slice(0, 512))
      .input('status', sql.NVarChar(32), runStatus)
      .input('runMessage', sql.NVarChar(sql.MAX), runMessage ? String(runMessage).slice(0, 500_000) : null)
      .input('startedAt', sql.BigInt, started)
      .input('finishedAt', sql.BigInt, finished)
      .input('stepsJson', sql.NVarChar(sql.MAX), safeJson(steps))
      .input('auditRawJson', sql.NVarChar(sql.MAX), safeJson(auditTrail, '[]'))
      .input(
        'auditConsolidatedJson',
        sql.NVarChar(sql.MAX),
        safeJson(auditTrailConsolidated)
      )
      .input('createdAt', sql.BigInt, finished).query(`
        INSERT INTO dbo.workflow_run_audit (
          id, tenant_id, owner_user_id, agent_id, workflow_name, status,
          run_message, started_at, finished_at, steps_json,
          audit_raw_json, audit_consolidated_json, created_at
        ) VALUES (
          @id, @tenantId, @ownerUserId, @agentId, @workflowName, @status,
          @runMessage, @startedAt, @finishedAt, @stepsJson,
          @auditRawJson, @auditConsolidatedJson, @createdAt
        )
      `);
    return id;
  } catch (err) {
    console.error('saveWorkflowRunAudit', err);
    return null;
  } finally {
    await closeControlSqlServer(pool);
  }
}

function parseJsonColumn(raw, fallback) {
  if (raw == null || raw === '') return fallback;
  try {
    return JSON.parse(String(raw));
  } catch {
    return fallback;
  }
}

/** List saved audit runs for the current tenant/user (optional agent filter). */
export async function listWorkflowRunAudits({ tenantId, userId, agentId, limit = 50 }) {
  if (!tenantId || !userId) return [];

  const capped = Math.min(Math.max(Number(limit) || 50, 1), 200);
  let pool;
  try {
    pool = await connectToControlSqlServer();
    await ensureWorkflowRunAuditTables(pool);
    const rq = pool
      .request()
      .input('tenantId', sql.Int, Number(tenantId))
      .input('ownerUserId', sql.Int, Number(userId))
      .input('limit', sql.Int, capped);

    const agentFilter = agentId ? String(agentId).trim() : '';
    if (agentFilter) {
      rq.input('agentId', sql.NVarChar(255), agentFilter.slice(0, 255));
    }

    const result = await rq.query(`
      SELECT TOP (@limit)
        id, agent_id, workflow_name, status, run_message,
        started_at, finished_at, created_at,
        steps_json, audit_raw_json, audit_consolidated_json
      FROM dbo.workflow_run_audit
      WHERE tenant_id = @tenantId AND owner_user_id = @ownerUserId
      ${agentFilter ? 'AND agent_id = @agentId' : ''}
      ORDER BY finished_at DESC
    `);

    return (result.recordset || []).map((row) => ({
      id: String(row.id),
      agentId: row.agent_id != null ? String(row.agent_id) : null,
      workflowName: String(row.workflow_name || ''),
      status: String(row.status || 'info'),
      runMessage: row.run_message != null ? String(row.run_message) : null,
      startedAt: Number(row.started_at || 0),
      finishedAt: Number(row.finished_at || 0),
      createdAt: Number(row.created_at || 0),
      steps: parseJsonColumn(row.steps_json, []),
      auditTrail: parseJsonColumn(row.audit_raw_json, []),
      auditTrailConsolidated: parseJsonColumn(row.audit_consolidated_json, []),
    }));
  } catch (err) {
    console.error('listWorkflowRunAudits', err);
    return [];
  } finally {
    await closeControlSqlServer(pool);
  }
}
