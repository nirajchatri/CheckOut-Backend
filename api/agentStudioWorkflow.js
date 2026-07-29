import { runWorkflowLocally } from './lib/workflowRunOrder.js';
import { listWorkflowRunAudits, saveWorkflowRunAudit } from './lib/workflowRunAudit.js';

/**
 * POST /api/agent-studio/workflow/run
 * Validates graph shape, optionally persists run audit trail to SQL Server.
 */
export async function postAgentStudioWorkflowRun(req, res) {
  try {
    const {
      workflowName,
      nodes,
      edges,
      agentId,
      runStatus,
      runMessage,
      startedAt,
      finishedAt,
      runLog,
      auditTrail,
      auditTrailConsolidated,
    } = req.body || {};

    if (!Array.isArray(nodes) || !Array.isArray(edges)) {
      return res.status(400).json({ ok: false, error: 'Expected `nodes` and `edges` arrays.' });
    }

    const out = runWorkflowLocally(workflowName, nodes, edges);
    if (!out.ok) {
      return res.status(422).json({ ok: false, error: out.error, steps: out.steps, workflowName: out.workflowName });
    }

    let savedRunId = null;
    const tenantId = req.context?.tenantId ?? null;
    const userId = req.context?.userId ?? null;

    if (tenantId && userId && Array.isArray(auditTrail) && auditTrail.length > 0) {
      savedRunId = await saveWorkflowRunAudit({
        tenantId,
        userId,
        agentId: agentId ? String(agentId) : null,
        workflowName: workflowName || out.workflowName,
        status: runStatus || 'info',
        runMessage: runMessage ? String(runMessage) : null,
        startedAt,
        finishedAt,
        steps: Array.isArray(runLog) ? runLog : out.steps,
        auditTrail,
        auditTrailConsolidated: Array.isArray(auditTrailConsolidated) ? auditTrailConsolidated : null,
      });
    }

    return res.json({
      ok: true,
      workflowName: out.workflowName,
      steps: out.steps,
      savedRunId,
      context: {
        email: req.context?.email || null,
        tenantId,
      },
    });
  } catch (err) {
    console.error('postAgentStudioWorkflowRun', err);
    return res.status(500).json({ ok: false, error: err?.message || 'Run failed.' });
  }
}

/**
 * GET /api/agent-studio/workflow/runs?agentId=&limit=
 * List persisted workflow run audit trails for the signed-in user.
 */
export async function getAgentStudioWorkflowRuns(req, res) {
  try {
    const tenantId = req.context?.tenantId ?? null;
    const userId = req.context?.userId ?? null;
    if (!tenantId || !userId) {
      return res.status(401).json({ ok: false, error: 'Sign in to view workflow run history.' });
    }

    const agentId = String(req.query?.agentId ?? '').trim() || null;
    const limit = Number(req.query?.limit ?? 50);

    const runs = await listWorkflowRunAudits({ tenantId, userId, agentId, limit });
    return res.json({ ok: true, runs });
  } catch (err) {
    console.error('getAgentStudioWorkflowRuns', err);
    return res.status(500).json({ ok: false, error: err?.message || 'Unable to load run history.' });
  }
}
