import { withAuthorizedCommandRequest } from '@/lib/services/ai/command-http-routing';
import { NextResponse } from 'next/server';
import { CommandFactory } from '@/lib/agentbase';
import { isValidUUID, findContentCreatorAgent, commandService, getCommandDbUuid, waitForCommandCompletion } from './command-helpers-1';
import { authorizeContentEdit, editFailure, editInput, persistContentEdit } from './content-access';
import { readEditedContent } from './edited-content';

async function handleCommandRequest(request: Request) {
    try {
        const parsed = editInput.safeParse(await request.json());
        if (!parsed.success) return editFailure(400, 'INVALID_REQUEST', 'Invalid content editing request.');
        const input = parsed.data;
        const access = await authorizeContentEdit(request, input);
        if (access instanceof Response) return access;
        const { db, content: originalContent, userId: effectiveUserId, segmentId: effectiveSegmentId,
            campaignId: effectiveCampaignId, additionalContext } = access;
        const { id: contentId, site_id: siteId } = originalContent;
        const { quickAction, styleControls, whatImGoodAt, topicsImInterestedIn, topicsToAvoid, aiPrompt } = input;
        const effectiveAgentId = input.agent_id ?? (await findContentCreatorAgent(siteId))?.agentId;
        const defaultStyleControls = {
            tone: "neutral",
            complexity: "moderate",
            creativity: "balanced",
            persuasiveness: "balanced",
            targetAudience: "mixed",
            engagement: "balanced",
            size: "medium"
        };
        const effectiveStyleControls = {
            ...defaultStyleControls,
            ...(styleControls || {})
        };
        const effectiveQuickAction = quickAction || 'improve';
        let contextMessage = `Edit the following content based on the specified parameters:

I need you to produce exceptional quality content that fully addresses the request. Please:

1. Maintain the requested tone and voice while enhancing clarity and engagement
2. Keep the content concise but comprehensive, focusing on delivering maximum value 
3. Ensure proper structure with clear sections, natural transitions, and logical flow
4. Optimize for both human readability and SEO where appropriate
5. Address all specified requirements and parameters in detail
6. Be creative while remaining factually accurate and authoritative

Original content to edit:
`;
        contextMessage += `Original Content:\nTitle: ${originalContent.title || 'No title'}\nDescription: ${originalContent.description || 'No description'}\nText: ${originalContent.text || 'No text'}\nType: ${originalContent.type || 'No type'}\n\n`;
        contextMessage += `Quick Action: ${effectiveQuickAction}\n`;
        contextMessage += `Style Controls:\n`;
        for (const [key, value] of Object.entries(effectiveStyleControls)) {
            contextMessage += `${key}: ${value}\n`;
        }
        contextMessage += `\n`;
        if (whatImGoodAt || topicsImInterestedIn || topicsToAvoid || aiPrompt) {
            contextMessage += `User Preferences:\n`;
            if (whatImGoodAt)
                contextMessage += `What I'm Good At: ${whatImGoodAt}\n`;
            if (topicsImInterestedIn)
                contextMessage += `Topics I'm Interested In: ${topicsImInterestedIn}\n`;
            if (topicsToAvoid)
                contextMessage += `Topics to Avoid: ${topicsToAvoid}\n`;
            if (aiPrompt)
                contextMessage += `Custom Instructions: ${aiPrompt}\n`;
            contextMessage += `\n`;
        }
        if (additionalContext) {
            contextMessage += `${additionalContext}\n\n`;
        }
        if (effectiveSegmentId)
            contextMessage += `Segment ID: ${effectiveSegmentId}\n`;
        if (effectiveCampaignId)
            contextMessage += `Campaign ID: ${effectiveCampaignId}\n`;
        contextMessage += `Site ID: ${siteId}\n`;
        contextMessage += `\nPlease format your response as a JSON object with the following structure:
{
  "title": "Edited title",
  "description": "Edited description",
  "text": "Edited content text"
}
`;
        contextMessage += `\n\nExact content values in JSON format for easier processing:
{
  "title": "${originalContent.title?.replace(/"/g, '\\"') || ''}",
  "description": "${originalContent.description?.replace(/"/g, '\\"') || ''}",
  "text": "${originalContent.text?.replace(/"/g, '\\"')?.substring(0, 1000) || ''}${originalContent.text && originalContent.text.length > 1000 ? '...' : ''}",
  "type": "${originalContent.type?.replace(/"/g, '\\"') || ''}"
}
`;
        const command = CommandFactory.createCommand({
            task: 'edit content',
            userId: effectiveUserId,
            agentId: effectiveAgentId,
            agentRole: 'Content Creator & Copywriter',
            site_id: siteId,
            description: 'Edit the content according to the specified quick action and style controls, while considering the user preferences.',
            targets: [
                {
                    deep_thinking: "Write a deep thinking reasoning about the content to be edited",
                },
                {
                    content: {
                        title: "Improved title for the content",
                        description: "Summary of the content",
                        text: "Final copy with the best format for the content type, for blog entries alwyas use markdown",
                    }
                }
            ],
            context: contextMessage,
            supervisor: [
                {
                    agent_role: 'content_editor',
                    status: 'not_initialized'
                },
                {
                    agent_role: 'content_reviewer',
                    status: 'not_initialized'
                }
            ],
            modelType: 'openrouter'
        });
        const internalCommandId = await commandService.submitCommand(command);
        const initialDbUuid = await getCommandDbUuid(internalCommandId);
        const { command: executedCommand, dbUuid, completed } = await waitForCommandCompletion(internalCommandId);
        const effectiveDbUuid = (dbUuid && isValidUUID(dbUuid)) ? dbUuid : initialDbUuid;
        if (!completed || !executedCommand || executedCommand.status !== 'completed') {
            return editFailure(500, 'COMMAND_EXECUTION_FAILED', 'The editing command did not complete successfully.');
        }
        const editedContent = readEditedContent(executedCommand.results, originalContent);
        if (!editedContent) return editFailure(502, 'INVALID_EDIT_RESULT', 'The editor did not return usable content.');
        const commandId = effectiveDbUuid ?? internalCommandId;
        if (!isValidUUID(commandId)) return editFailure(503, 'COMMAND_NOT_CONFIRMED', 'The editing command could not be confirmed.');
        const writeFailure = await persistContentEdit(db, originalContent, editedContent, commandId);
        if (writeFailure) return writeFailure;
        return NextResponse.json({
            success: true,
            data: {
                command_id: commandId,
                status: executedCommand.status,
                contentId,
                siteId,
                segmentId: effectiveSegmentId,
                campaignId: effectiveCampaignId,
                original_content: {
                    title: originalContent.title,
                    description: originalContent.description,
                    text: originalContent.text,
                    type: originalContent.type
                },
                edited_content: { ...editedContent, type: originalContent.type },
                applied_actions: {
                    quick_action: effectiveQuickAction,
                    style_controls: effectiveStyleControls
                },
                saved_to_database: true
            }
        }, { status: 200 });
    }
    catch {
        return NextResponse.json({ success: false, error: { code: 'INTERNAL_SERVER_ERROR', message: 'An error occurred while processing the request' } }, { status: 500 });
    }
}
export async function POST(request: Request) { return withAuthorizedCommandRequest(request, handleCommandRequest); }
