const { REST, Routes, SlashCommandBuilder } = require('discord.js');
const { logFailure } = require('./utils/interactionResponses');
const { mycgas, mybases, cgasleaderboard, baseleaderboard, cgastour, bases } = require('./commands/aviationTours');
require('dotenv').config();
const sharedRegistration = process.env.OC_REGISTRATION_ENABLED === 'true';

const commands = [
  require('./commands/training').definition.toJSON(),
  require('./commands/trainingConfig').definition.toJSON(),
  require('./commands/qualification').definition.toJSON(),
  require('./commands/pilot').definition.toJSON(),
  new SlashCommandBuilder().setName('myactivity').setDescription('Show pilot activity status and lifetime statistics')
    .addUserOption(o => o.setName('user').setDescription('Staff: linked Discord member to view').setRequired(false))
    .addIntegerOption(o => o.setName('pilot_id').setDescription('Staff: public numeric vUSCG Pilot ID').setRequired(false).setMinValue(1)).toJSON(),
  new SlashCommandBuilder().setName('myairports').setDescription('Show airports visited through accepted PIREP arrivals')
    .addUserOption(o => o.setName('user').setDescription('Staff: linked Discord member to view').setRequired(false))
    .addIntegerOption(o => o.setName('pilot_id').setDescription('Staff: public numeric vUSCG Pilot ID').setRequired(false).setMinValue(1)).toJSON(),
  ...[mycgas, mybases, cgasleaderboard, baseleaderboard, cgastour, bases].map(command => command.definition.toJSON()),
  new SlashCommandBuilder().setName('help').setDescription('Show bot commands available to you').toJSON(),
  new SlashCommandBuilder()
  .setName('activate')
  .setDescription('Activate a user and open a training thread')
  .addIntegerOption(option =>
    option.setName('pilot_id')
      .setDescription('Pilot ID (e.g., 1234)')
      .setRequired(true)
  )
  .addUserOption(option =>
    option.setName('user')
      .setDescription(sharedRegistration ? 'Only needed when the pilot has no verified Discord link' : 'Discord user to activate')
      .setRequired(!sharedRegistration)
  )
  .addStringOption(option => {
    if (sharedRegistration) option.setMaxLength(500);
    return option.setName('notes')
      .setDescription('Optional welcome note. Visible to the pilot and staff in a new training thread.')
      .setRequired(false);
  })
  .addStringOption(option =>
    option.setName('low_hours')
      .setDescription(sharedRegistration ? 'Send Stage Zero instructions? Leave blank to choose during review.' :
        'Send Stage Zero instructions? Leave blank to skip. Staff decide for each pilot.')
      .setRequired(false)
      .addChoices(
        { name: 'Yes, send Stage Zero instructions', value: 'yes' },
      )
  )
  .toJSON(),


new SlashCommandBuilder()
  .setName('moveaircraft')
  .setDescription('Move an aircraft to a new current location (Command Staff or Instructor Pilot)')
  .addStringOption(option =>
    option.setName('registration')
      .setDescription('Aircraft registration (e.g., C6052)')
      .setRequired(true))
  .addStringOption(option =>
    option.setName('airport')
      .setDescription('New current location ICAO (e.g., KPIE)')
      .setRequired(true))
  .addStringOption(option =>
    option.setName('reason')
      .setDescription('Reason for move (optional)')
      .setRequired(true))
  .addStringOption(option =>
     option.setName('status')
    .setDescription('Optional new aircraft status')
    .setRequired(false)
    .addChoices(
      { name: 'Active (A)', value: 'A' },
      { name: 'Maintenance (M)', value: 'M' },
      { name: 'Stored (S)', value: 'S' },
      { name: 'Retired (R)', value: 'R' },
      { name: 'Scrapped (C)', value: 'C' },
    )
)

  
  .toJSON(),
// Mission generator command
new SlashCommandBuilder()
  .setName('mission')
  .setDescription('Generate a mission based on type, aircraft, and optional base')
  .addStringOption(option =>
    option.setName('type')
      .setDescription('Select mission type')
      .setRequired(true)
      .addChoices(
        { name: 'Search and Rescue (SAR)', value: 'SAR' },
        { name: 'Law Enforcement (LE)', value: 'LE' },
        { name: 'Maritime Security Patrol (MSP)', value: 'MSP' },
        { name: 'Drug Interdiction (HITRON)', value: 'HITRON' },
        { name: 'Environmental Patrol (EP)', value: 'EP' },
        { name: 'Medical Evacuation (ME)', value: 'ME' },
        { name: 'Repositioning (R)', value: 'R' },
        { name: 'Training (T)', value: 'T' }
      )
  )
  .addStringOption(option =>
    option.setName('aircraft')
      .setDescription('Select aircraft type')
      .setRequired(true)
      .addChoices(
        { name: 'AS65 (MH65)', value: 'AS65' },
        { name: 'H60 (MH60)', value: 'H60' },
        { name: 'C27J', value: 'C27J' },
        { name: 'CN35', value: 'CN35' },
        { name: 'C30J', value: 'C30J' }
      )
  )
  .addStringOption(option =>
    option.setName('base')
      .setDescription('Optional base airport ICAO (e.g., KVQQ)')
      .setRequired(false)
  )
  .addStringOption(option =>
    option.setName('duration')
      .setDescription('Approximate mission duration')
      .setRequired(false)
      .addChoices(
        { name: 'Short', value: 'short' },
        { name: 'Medium', value: 'medium' },
        { name: 'Long', value: 'long' }
      )
  )
  .addBooleanOption(option => option.setName('preview')
    .setDescription('Opt in to a private synthetic exercise preview').setRequired(false))
  .toJSON(),

// Jumpseat command
// Manual PIREP command
  new SlashCommandBuilder()
  .setName('manualpirep')
  .setDescription('File a manual PIREP for yourself or, for authorized staff, for another pilot')
  .addStringOption(o => o.setName('registration').setDescription('Aircraft registration (e.g., C6052)').setRequired(true))
  .addStringOption(o => o.setName('dep').setDescription('Departure ICAO').setRequired(true))
  .addStringOption(o => o.setName('arr').setDescription('Arrival ICAO').setRequired(true))
  .addStringOption(o => o.setName('time').setDescription('Flight time: 90, 90m, 1.5, 1.5h, or 1:30').setRequired(true))
  .addStringOption(o => o.setName('route').setDescription('Optional route string (free text)').setRequired(false))
  .addNumberOption(o => o.setName('distance_nm').setDescription('Optional distance in NM (overrides auto-calculated distance)').setRequired(false))

  .addStringOption(o => o.setName('notes').setDescription('Optional notes').setRequired(false))
  .addBooleanOption(o => o.setName('relocate').setDescription('Allow arrival relocation for self-filing (default yes); unavailable for staff filing'))
  .addIntegerOption(o => o.setName('pilot').setDescription('Staff filing only: numeric part of the target pilot ID')
    .setMinValue(1).setMaxValue(4294967295))
  .toJSON(),

  new SlashCommandBuilder()
    .setName('location')
    .setDescription('Get aircraft info by Registration, Type, or Airport ID')
    .addStringOption(option =>
      option.setName('search')
        .setDescription('Enter Registration (C6532), Type (C30J), or Airport ID (KFMH)')
        .setRequired(true)
    )
    .toJSON(),


  new SlashCommandBuilder()
    .setName('activity90')
    .setDescription('Force-run the 90-day pilot activity report (Admin only)')
    .addBooleanOption(option =>
      option.setName('show_full_list')
        .setDescription('Include full active pilot roster pages (default: true)')
        .setRequired(false)
    )
    .toJSON(),

    new SlashCommandBuilder()
  .setName('forceranksync')
  .setDescription('Force recalculation of all pilot ranks based on hours (Admin only)')
  .toJSON(),

];

if (process.argv.includes('--print')) {
  console.log(JSON.stringify(commands));
} else {
  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);

  (async () => {
    try {
      await rest.put(
        Routes.applicationGuildCommands(process.env.CLIENT_ID, process.env.GUILD_ID),
        { body: commands }
      );
      console.log('✅ Slash commands registered.');
    } catch (error) {
      logFailure('Failed to register commands', error);
      process.exitCode = 1;
    }
  })();
}
