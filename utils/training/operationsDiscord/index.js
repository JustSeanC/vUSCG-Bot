const training = require('../service');
const { createPirepBridge } = require('../../pirepBridge');
const { signoffReview } = require('../../pirepReview');
const { PIREP_STATE } = require('../../pirepEvidence');
const { checkRate } = require('../discord');
const { open, handle, prefix, currentGuild, privateReply } = require('./session');
const pilot = require('./pilot');
const roster = require('./roster');
const { evaluate, enrollment } = require('./workflows');

const navigation = { manage: pilot.manage, progress: pilot.progress, roster: roster.browse, reports: roster.reports };
const context = ctx => ({ ...ctx, navigation });
const recover = (state, notice) => state.pilot ? pilot.manage(state, notice) : roster.browse(state, notice);

async function openPilotOps(ctx) {
  if (!currentGuild(ctx.interaction)) return privateReply(ctx.interaction, 'Training is available only in the configured vUSCG server.');
  checkRate(ctx.interaction.user.id);
  const action = ctx.interaction.options.getSubcommand();
  return open(context(ctx), async state => {
    if (action === 'roster') return roster.browse(state);
    await pilot.target(state, { pilot_id: ctx.interaction.options.getInteger('pilot_id') });
    return pilot.manage(state);
  }, recover);
}

function openPirepEvaluation(ctx, pirepId, revision) {
  return open(context(ctx), async state => {
    checkRate(ctx.interaction.user.id);
    state.review = await signoffReview(ctx.bridge ?? createPirepBridge(), pirepId, { state: PIREP_STATE.PENDING, revision });
    await pilot.target(state, await training.reviewablePilot(ctx.db, pirepId));
    return evaluate(state, pirepId);
  }, recover);
}

function activationEnrollment(ctx, activatedPilot, content) {
  return open(context(ctx), async state => {
    await pilot.target(state, activatedPilot);
    return enrollment(state, true, content);
  }, (state, notice) => enrollment(state, true, notice), { mode: 'activation', content });
}

module.exports = { prefix, openPilotOps, handle, openPirepEvaluation, activationEnrollment };
