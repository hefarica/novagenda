/**
 * Orquestador multiagente nativo de NOVAGENDA.
 *
 * Fases: Parser → Validator → Scheduler → Executor → Communicator.
 * No usa Python/CrewAI ni dependencias nuevas. El estado real sigue en la
 * agenda local; este módulo solo coordina las primitivas ya existentes.
 */
import { store } from '../store.mjs';
import { dateKeyOfIso, timezoneOf } from '../agenda/time.mjs';
import { requiresConfirmation } from './schema.mjs';
import { assessToolResult } from './rea.mjs';
import { REALogger } from './reaLogger.mjs';
import { parseIntent as parserAgent } from './subAgents/parser.mjs';
import { validateParsedIntent as validatorAgent } from './subAgents/validator.mjs';
import { optimizeSchedule as schedulerAgent } from './subAgents/scheduler.mjs';
import { executeIntent as executorAgent } from './subAgents/executor.mjs';
import { formulateReply as communicatorAgent } from './subAgents/communicator.mjs';

export const ORCHESTRATOR_ROLES = Object.freeze({
  parser: { name: 'parser', specialty: 'interpretar_intencion' },
  validator: { name: 'validator', specialty: 'verificar_datos' },
  scheduler: { name: 'scheduler', specialty: 'optimizar_horarios' },
  executor: { name: 'executor', specialty: 'ejecutar_acciones' },
  communicator: { name: 'communicator', specialty: 'formular_respuestas' }
});

export class TeamOrchestrator {
  constructor({ logger = null } = {}) {
    this.logger = logger || new REALogger();
  }

  phase({ phase, agent, input, output, assessment }) {
    return this.logger.logPhase({ phase, agent, input, output, assessment });
  }

  buildPending(intent, text, validation) {
    return {
      type: 'slot_filling',
      action: validation.originalAction || intent?.action || null,
      args: validation.partialArgs || intent?.args || {},
      originalText: text,
      question: validation.question,
      missingField: validation.missingField || null,
      createdAt: new Date().toISOString()
    };
  }

  async orchestrate(userMessage, context = {}) {
    const data = context.data || store.get();
    const settings = context.settings || data.settings || {};
    const timezone = context.timezone || timezoneOf(settings);
    const todayKey = context.todayKey || dateKeyOfIso(new Date().toISOString(), timezone);
    let text = String(userMessage || '').trim();

    const previous = context.pending || context.previousContext || null;
    if (previous?.type === 'slot_filling' && previous.originalText) {
      text = `${previous.originalText} ${text}`.trim();
    }

    const baseContext = {
      ...context,
      data,
      settings,
      timezone,
      todayKey,
      text,
      dryRun: context.dryRun !== false
    };

    try {
      // 1. PARSER
      const parsed = await parserAgent(text, baseContext);
      this.phase({
        phase: 'reason',
        agent: 'parser',
        input: { text },
        output: parsed,
        assessment: { passed: parsed.ok === true, confidence: parsed.confidence }
      });
      if (!parsed.ok) {
        return this.result({ reply: 'Necesito una instrucción para continuar.', trace: this.logger.getTrace() });
      }

      // 2. VALIDATOR
      const validated = await validatorAgent(parsed.intent, baseContext);
      this.phase({
        phase: 'validate',
        agent: 'validator',
        input: parsed.intent,
        output: validated,
        assessment: { passed: validated.valid === true }
      });
      if (!validated.ok) {
        const pending = this.buildPending(parsed.intent, text, validated);
        return this.result({
          reply: validated.question,
          intent: { action: 'preguntar', args: { question: validated.question } },
          pending,
          trace: this.logger.getTrace(),
          assessment: { passed: false, missingField: validated.missingField }
        });
      }

      const intent = validated.intent;
      if (previous?.type === 'slot_filling' && previous.args && typeof previous.args === 'object') {
        intent.args = {
          ...previous.args,
          ...(intent.args || {}),
          ...(previous.args.title ? { title: previous.args.title } : {})
        };
      }
      if (requiresConfirmation(intent.action) && context.confirmed !== true) {
        const pending = {
          type: 'confirm',
          action: intent.action,
          args: intent.args || {},
          originalText: text,
          summary: `ejecutar ${intent.action}`,
          createdAt: new Date().toISOString()
        };
        return this.result({
          reply: `Voy a ${intent.action}. ¿Confirmas? Responde «sí» para ejecutar.`,
          intent: { action: intent.action, args: intent.args || {} },
          pending,
          trace: this.logger.getTrace()
        });
      }

      // 3. SCHEDULER (solo acciones con horario)
      let schedule = null;
      if (['crear_cita', 'mover_cita', 'crear_meet', 'buscar_huecos'].includes(intent.action)) {
        schedule = await schedulerAgent(intent, { ...baseContext, includeGoogle: context.includeGoogle !== false });
        this.phase({
          phase: 'schedule',
          agent: 'scheduler',
          input: { action: intent.action, args: intent.args },
          output: schedule,
          assessment: { passed: schedule?.ok !== false, skipped: schedule?.skipped === true }
        });
      }

      // 4. EXECUTOR
      const execution = await executorAgent(intent, baseContext);
      const assessment = context.dryRun === true
        ? { ok: true, action: intent.action, issues: [] }
        : assessToolResult({ action: intent.action, args: intent.args, result: execution });
      this.phase({
        phase: 'execute',
        agent: 'executor',
        input: { action: intent.action, args: intent.args },
        output: execution,
        assessment
      });
      if (!assessment.ok && execution.ok === true) {
        return this.result({
          reply: `La acción no quedó confirmada: ${assessment.issues.join(' ')}`,
          intent: { action: intent.action, args: intent.args },
          result: execution,
          actions: execution.actions || [],
          trace: this.logger.getTrace(),
          assessment
        });
      }

      // 5. COMMUNICATOR
      const communicated = await communicatorAgent({
        action: intent.action,
        intent,
        result: execution,
        schedule,
        dryRun: context.dryRun === true
      });
      this.phase({
        phase: 'communicate',
        agent: 'communicator',
        input: { action: intent.action },
        output: communicated,
        assessment: { passed: communicated.ok === true }
      });

      return this.result({
        reply: communicated.reply,
        intent: { action: intent.action, args: intent.args || {} },
        result: execution,
        actions: execution.actions || [],
        pending: null,
        schedule,
        trace: this.logger.getTrace(),
        assessment
      });
    } catch (error) {
      this.phase({
        phase: 'assess',
        agent: 'orchestrator',
        input: { text },
        output: { error: String(error?.message || error) },
        assessment: { passed: false }
      });
      return this.result({
        ok: false,
        reply: `No pude completar la orquestación: ${String(error?.message || error).slice(0, 300)}`,
        trace: this.logger.getTrace(),
        errorCode: error?.code || 'ORCHESTRATOR_ERROR'
      });
    }
  }

  result(payload) {
    const trace = payload.trace || this.logger.getTrace();
    return {
      ok: payload.ok !== false,
      reply: String(payload.reply || 'Listo.').slice(0, 2000),
      intent: payload.intent || null,
      result: payload.result || null,
      actions: payload.actions || [],
      pending: payload.pending || null,
      schedule: payload.schedule || null,
      assessment: payload.assessment || null,
      trace,
      readableTrace: this.logger.getReadableTrace(),
      durationMs: this.logger.durationMs,
      ...(payload.errorCode ? { errorCode: payload.errorCode } : {})
    };
  }
}

export function createTeamOrchestrator(options = {}) {
  return new TeamOrchestrator(options);
}

export default { TeamOrchestrator, ORCHESTRATOR_ROLES, createTeamOrchestrator };
