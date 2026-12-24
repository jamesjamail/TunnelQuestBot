import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import type { SlashCommand } from '../../../types';
import { versionReply } from '../../devVersion';
import { gracefullyHandleError } from '../../helpers/errors';

const command: SlashCommand = {
	command: new SlashCommandBuilder()
		.setName('version')
		.setDescription('display version information'),
	execute: async (interaction) => {
		try {
			return await interaction.reply({
				content: versionReply(
					process.env.TUNNELQUESTBOT_VERSION,
					process.env.TUNNELQUESTBOT_BUILD_DATE,
				),
				flags: MessageFlags.Ephemeral,
			});
		} catch (error) {
			await gracefullyHandleError(error, interaction, command);
		}
	},
	cooldown: 10,
};

export default command;
