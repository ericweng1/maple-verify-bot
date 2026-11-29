const { Client, GatewayIntentBits, SlashCommandBuilder, EmbedBuilder, REST, Routes, MessageFlags } = require('discord.js');
const http = require('http');

const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers]
});

const claimedCharacters = new Map();

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

function detectJobRoleName(text) {
    if (!text) return null;
    const lower = text.toLowerCase();

    if (/\b(c[l1i]er[l1i]c|priest|b[l1i]shop)\b/.test(lower)) return 'Cleric';
    if (/\b(mag[l1i]c[l1i]an|w[l1i]zard|mage|f[l1i]re\/po[l1i]son|[l1i]ce\/l[l1i]ghtn[l1i]ng|arch\s*mage)\b/.test(lower)) return 'Mage';
    if (/\b(warr[l1i]or|f[l1i]ghter|page|spearman|crusader|wh[l1i]te\s*kn[l1i]ght|dragon\s*kn[l1i]ght|hero|palad[l1i]n|dark\s*kn[l1i]ght)\b/.test(lower)) return 'Warrior';
    if (/\b(bowman|hunter|crossbowman|ranger|sn[l1i]per|bowmaster|marksman)\b/.test(lower)) return 'Bowman';
    if (/\b(rogue|assass[l1i]n|band[l1i]t|herm[l1i]t|ch[l1i]ef\s*band[l1i]t|n[l1i]ght\s*lord|shadower)\b/.test(lower)) return 'Rogue';

    return null;
}

// 1. Check ClassicRank (handles 403 anti-bot challenge gracefully)
async function getClassicRankData(characterName) {
    const exact = encodeURIComponent(characterName);
    const candidateUrls = [
        `https://classicrank.com/user/windia/${exact}`,
        `https://classicrank.com/user/zenith/${exact}`,
        `https://classicrank.com/user/${exact}`
    ];

    const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml'
    };

    try {
        let saw403 = false;

        for (const url of candidateUrls) {
            const response = await fetchWithTimeout(url, { headers, redirect: 'follow' }, 8000);
            const html = await response.text();

            if (response.status === 403 || html.includes('Quick check')) {
                saw403 = true;
                continue;
            }

            if (response.status === 404 || !response.ok) continue;
            if (html.toLowerCase().includes('character not found')) continue;

            const charInfoIdx = html.indexOf('CHARACTER INFO');
            if (charInfoIdx !== -1) {
                const profileHtml = html.substring(charInfoIdx, charInfoIdx + 1200);
                const cleanProfile = profileHtml.replace(/<[^>]*>/g, ' ');
                const jobRole = detectJobRoleName(cleanProfile);
                if (jobRole) return { status: 'found', jobRole };
            }

            const cleanText = html.replace(/<[^>]*>/g, ' ');
            return { status: 'found', jobRole: detectJobRoleName(cleanText) };
        }

        if (saw403) {
            console.warn(`ClassicRank blocked request (403 Quick check) for ${characterName} — falling back to screenshot verification.`);
            return { status: 'blocked', jobRole: null };
        }

        return { status: 'not_found', jobRole: null };
    } catch (error) {
        console.error('ClassicRank Lookup Error:', error);
        return { status: 'blocked', jobRole: null };
    }
}

// 2. Cloud OCR via OCR.space using downloaded image buffer (base64Image)
async function parseScreenshot(imageUrl, mimeType = 'image/png') {
    try {
        const imgResponse = await fetchWithTimeout(imageUrl, {}, 8000);
        if (!imgResponse.ok) {
            console.error('Attachment Download Error:', imgResponse.status);
            return { rawText: '', jobRole: null };
        }

        const arrayBuffer = await imgResponse.arrayBuffer();
        const base64String = Buffer.from(arrayBuffer).toString('base64');
        const ext = mimeType.includes('jpeg') || mimeType.includes('jpg') ? 'JPG' : 'PNG';

        const apiKey = process.env.OCR_API_KEY || 'helloworld';
        const body = new URLSearchParams({
            apikey: apiKey,
            base64Image: `data:image/${ext.toLowerCase()};base64,${base64String}`,
            filetype: ext,
            language: 'eng',
            isOverlayRequired: 'false',
            scale: 'true',
            OCREngine: '2'
        });

        const response = await fetchWithTimeout(
            'https://api.ocr.space/parse/image',
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: body.toString()
            },
            10000
        );
        const data = await response.json();

        if (data.IsErroredOnProcessing || !data.ParsedResults?.[0]) {
            console.error('OCR.space API Error:', data.ErrorMessage || data);
            return { rawText: '', jobRole: null };
        }

        const rawText = data.ParsedResults[0].ParsedText || '';
        console.log('OCR rawText:', JSON.stringify(rawText));
        return { rawText, jobRole: detectJobRoleName(rawText) };
    } catch (error) {
        console.error('OCR Fetch Error:', error);
        return { rawText: '', jobRole: null };
    }
}

client.once('clientReady', async () => {
    console.log(`✅ Bot Logged in as ${client.user.tag}!`);

    const command = new SlashCommandBuilder()
        .setName('verify')
        .setDescription('Verify your MapleStory Classic character, job role, and nickname.')
        .addStringOption(option =>
            option.setName('character')
                .setDescription('Your exact in-game character name')
                .setRequired(true)
        )
        .addAttachmentOption(option =>
            option.setName('screenshot')
                .setDescription('Screenshot of your Character Info window in-game')
                .setRequired(true)
        );

    const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
    try {
        await rest.put(Routes.applicationCommands(process.env.CLIENT_ID), {
            body: [command.toJSON()]
        });
        console.log('✅ Slash command /verify registered.');
    } catch (error) {
        console.error('Command Registration Error:', error);
    }
});

client.on('interactionCreate', async interaction => {
    if (!interaction.isChatInputCommand() || interaction.commandName !== 'verify') return;

    try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    } catch (err) {
        console.error('Defer Reply Timeout:', err);
        return;
    }

    try {
        const member = interaction.member;

        const jobRoleNames = ['cleric', 'mage', 'warrior', 'bowman', 'rogue', 'beginner'];
        const alreadyHasJob = member.roles.cache.some(r => jobRoleNames.includes(r.name.toLowerCase()));

        if (alreadyHasJob) {
            return interaction.editReply('❌ You are already verified and already possess a class role!');
        }

        const rawIgn = interaction.options.getString('character').trim();
        const ignKey = rawIgn.toLowerCase();
        const attachment = interaction.options.getAttachment('screenshot');

        if (!/^[a-zA-Z0-9]{4,12}$/.test(rawIgn)) {
            return interaction.editReply('❌ Invalid IGN. MapleStory names must be 4–12 letters or numbers with no spaces.');
        }

        if (claimedCharacters.has(ignKey) && claimedCharacters.get(ignKey) !== interaction.user.id) {
            return interaction.editReply(`❌ **${rawIgn}** has already been verified by another member in this server.`);
        }

        if (!attachment.contentType || !attachment.contentType.startsWith('image/')) {
            return interaction.editReply('❌ Please upload a valid image file (PNG or JPEG).');
        }

        // 1. Check ClassicRank (if not blocked by 403)
        console.log(`1. Checking ClassicRank for ${rawIgn}`);
        const trackerData = await getClassicRankData(rawIgn);

        if (trackerData.status === 'not_found') {
            return interaction.editReply(
                `❌ Could not find **${rawIgn}** on ClassicRank (\`classicrank.com/user/windia/${rawIgn}\`).\n` +
                `*Make sure your character has been scanned or uploaded to ClassicRank first!*`
            );
        }

        // 2. Read IGN & Job from screenshot via Cloud OCR
        console.log(`2. Running OCR on ${attachment.url}`);
        const ocrData = await parseScreenshot(attachment.url, attachment.contentType);

        // Verify the character name appears in the screenshot (prevents using someone else's screenshot)
        const normalizedOcr = ocrData.rawText.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (!normalizedOcr.includes(ignKey)) {
            return interaction.editReply(
                `❌ **Name Mismatch:** Could not read **${rawIgn}** in your Character Info screenshot.\n` +
                `*Double-click your character in-game so the Character Info box clearly shows your name and job, then try again!*`
            );
        }

        // Strict Anti-Spoofing if ClassicRank returned a job
        if (trackerData.jobRole && ocrData.jobRole && trackerData.jobRole.toLowerCase() !== ocrData.jobRole.toLowerCase()) {
            return interaction.editReply(
                `❌ **Class Mismatch:** ClassicRank lists **${rawIgn}** as **${trackerData.jobRole}**, ` +
                `but your screenshot shows **${ocrData.jobRole}**.\n` +
                `*Please upload a screenshot matching your character's actual class.*`
            );
        }

        const foundJobName = trackerData.jobRole || ocrData.jobRole;
        const detectedRoleName = foundJobName || 'Beginner';
        const guild = interaction.guild;

        console.log(`3. Assigning roles/nickname for ${rawIgn} (Role: ${detectedRoleName})`);
        await member.setNickname(rawIgn, 'Verified MapleStory Classic IGN');

        if (process.env.VERIFIED_ROLE_ID) {
            await member.roles.add(process.env.VERIFIED_ROLE_ID);
        }

        let assignedJobText = foundJobName
            ? 'None (Class role missing in server)'
            : "Can't detect class, so setting to Beginner (role missing in server)";

        const jobRole = guild.roles.cache.find(r => r.name.toLowerCase() === detectedRoleName.toLowerCase());
        if (jobRole) {
            await member.roles.add(jobRole);
            assignedJobText = foundJobName
                ? `**${jobRole.name}**`
                : `Can't detect class, so setting to **${jobRole.name}**`;
        }

        claimedCharacters.set(ignKey, interaction.user.id);

        const embed = new EmbedBuilder()
            .setTitle('✅ Character Verified!')
            .setDescription(
                `Welcome, **${rawIgn}**!\n` +
                `• **Nickname:** Locked to \`${rawIgn}\`\n` +
                `• **Class Role:** ${assignedJobText}`
            )
            .setColor(0x00FF00);

        await interaction.editReply({ embeds: [embed] });

    } catch (error) {
        console.error('Interaction Execution Error:', error);
        await interaction.editReply('❌ An unexpected error occurred while processing your verification.').catch(() => {});
    }
});

client.on('error', err => console.error('Discord Client Error:', err));
client.login(process.env.DISCORD_TOKEN).catch(err => console.error('❌ Login Failed:', err));

const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('MapleStory Classic Verification Bot is online!\n');
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`🌐 Web server listening on port ${PORT}`);
});
