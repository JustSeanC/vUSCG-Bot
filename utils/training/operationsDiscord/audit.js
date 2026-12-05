const { MessageFlags } = require('discord.js');
const audit = require('../auditExport');
const { staffActor } = require('../signoff');
const { assertStaff } = require('../operations');
const { noMentions } = require('../discord');
const { TrainingError } = require('../validation');
const { card, screen, ButtonStyle } = require('./session');

const field = (id, label, max, required = false) => ({ id, label, max, required });

function exportForm(state, back) {
  assertStaff(state.actor, true);
  const view = screen(state, card('Export Training Records').setDescription([
    'Create a private ZIP containing five CSV worksheets.',
    'Choose a calendar year, a date range, or all time. Leave program, pilot, or status blank to include all.',
    'Handle the download as a private auditor document.',
  ].join('\n')), { back });
  view.buttons(['Choose Report Scope', {
    title: 'Training audit scope',
    fields: [
      field('period', 'Year, all, or date..date (YYYY-MM-DD)', 24, true),
      field('program', 'Program code or all', 32),
      field('pilot', 'Public pilot CID or all', 20),
      field('status', 'Active, Paused, Completed, or all', 12),
    ],
    submit: (_event, _value, values) => review(state, audit.auditScope(values), back),
  }, ButtonStyle.Primary]);
  return view.show();
}

function review(state, scope, back) {
  assertStaff(state.actor, true);
  const view = screen(state, card('Confirm audit export').setDescription([
    `Period: ${scope.start ? scope.start + ' to ' + scope.end : 'All time'}`,
    `Pilot: ${scope.pilot ? 'C' + scope.pilot : 'All'}`,
    `Program: ${scope.program ?? 'All'}`,
    `Enrollment status: ${scope.status}`,
  ].join('\n')), { back: () => exportForm(state, back) });
  view.buttons(['Generate Private Export', async interaction => {
    const ctx = { db: state.db, interaction, roles: state.roles };
    const actor = await staffActor(ctx, 'configure', state.actor);
    await audit.exportAudit(state.db, actor, interaction.id, scope, async ({ id, zip }) => {
      await staffActor(ctx, 'configure', actor);
      if (interaction.attachmentSizeLimit && zip.length > interaction.attachmentSizeLimit) {
        throw new TrainingError('The complete ZIP exceeds this Discord upload limit. Narrow the scope.');
      }
      await interaction.followUp({ content: `Training audit \`${id}\` · private download`,
        files: [{ attachment: zip, name: 'vuscg-training-audit-' + id + '.zip' }], flags: MessageFlags.Ephemeral, allowedMentions: noMentions });
    });
    return back();
  }, ButtonStyle.Primary]);
  return view.show();
}

module.exports = { exportForm };
