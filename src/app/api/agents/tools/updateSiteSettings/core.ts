import { supabaseAdmin } from '@/lib/database/supabase-client';
import { trySyncConnectedCustomerSupportVoiceAgent } from '@/lib/services/zavu/voice-sync';
import {
  deleteRedisKeys,
  readRedisJson,
  writeRedisJson,
} from '@/lib/services/redis-json-cache';
import { refreshSiteConfigurationCaches } from '@/lib/services/site-configuration-cache';

export interface SiteSettingsParams {
  action: 'get' | 'update';
  about?: string;
  company_size?: string;
  industry?: string;
  branding?: any;
  customer_journey?: any;
  products?: any[];
  services?: any[];
  swot?: any;
  locations?: any[];
  marketing_budget?: any;
  marketing_channels?: any[];
  social_media?: any[];
  team_members?: any[];
  team_roles?: any[];
  org_structure?: any;
  competitors?: any[];
  goals?: any;
  channels?: any;
  business_hours?: any;
  press_releases?: any[];
  partnerships?: any[];
  competitor_info?: any;
  diversity_info?: any;
  office_locations?: any[];
  /** Default site language for emails/docs: en | es | fr | de | ja */
  default_locale?: 'en' | 'es' | 'fr' | 'de' | 'ja';
}

// Visual references are upload-owned, even when the agent echoes a stale settings object.
function textBrandingPatch(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Branding must be an object.');
  const text = { ...value } as Record<string, unknown>;
  delete text.visual_references;
  if (!Object.keys(text).length) throw new Error('Provide branding fields other than visual references.');
  return text;
}

/**
 * Core function to manage site settings (get or update)
 * @param site_id - The ID of the site
 * @param params - The settings parameters (must include action)
 * @returns Result object with success status and details
 */
export async function siteSettingsCore(site_id: string, params: SiteSettingsParams) {
  try {
    const { action, ...updatesParams } = params;
    const settingsCacheKey = `cache:site-settings:${site_id}`;

    if (action === 'get') {
      console.log(`[SiteSettings] 🔍 Getting settings for site: ${site_id}`);
      const cached = await readRedisJson<Record<string, unknown>>(
        settingsCacheKey,
      );
      if (cached) {
        return {
          success: true,
          data: cached,
          message: 'Settings retrieved successfully',
        };
      }
      
      const { data: settings, error: fetchError } = await supabaseAdmin
        .from('settings')
        .select('*')
        .eq('site_id', site_id)
        .single();

      if (fetchError && fetchError.code !== 'PGRST116') {
        console.error(`[SiteSettings] ❌ Error fetching settings:`, fetchError);
        throw new Error(`Failed to fetch settings: ${fetchError.message}`);
      }

      if (settings) await writeRedisJson(settingsCacheKey, settings, 300);
      return {
        success: true,
        data: settings || {},
        message: settings ? 'Settings retrieved successfully' : 'No settings found'
      };
    }

    if (action === 'update') {
      console.log(`[SiteSettings] 🔧 Updating settings for site: ${site_id}`);
      
      // Filter out undefined values
      const updates: any = {};
      Object.keys(updatesParams).forEach(key => {
        if ((updatesParams as any)[key] !== undefined) {
          updates[key] = (updatesParams as any)[key];
        }
      });

      if (updates.default_locale !== undefined) {
        const allowed = ['en', 'es', 'fr', 'de', 'ja'];
        if (!allowed.includes(updates.default_locale)) {
          return {
            success: false,
            message: `Invalid default_locale. Allowed: ${allowed.join(', ')}`,
            updated: false
          };
        }
      }

      if (Object.keys(updates).length === 0) {
        return {
          success: false,
          message: 'No settings provided to update',
          updated: false
        };
      }

      const branding = updates.branding === undefined ? undefined : textBrandingPatch(updates.branding);
      // Check if settings record exists first
      const { data: existingSettings, error: fetchError } = await supabaseAdmin
        .from('settings')
        .select('id, branding, updated_at')
        .eq('site_id', site_id)
        .single();

      if (fetchError && fetchError.code !== 'PGRST116') {
        console.error(`[SiteSettings] ❌ Error fetching existing settings:`, fetchError);
        throw new Error(`Failed to fetch existing settings: ${fetchError.message}`);
      }

      if (branding) {
        const raw = existingSettings?.branding;
        const stored = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (stored != null && (typeof stored !== 'object' || Array.isArray(stored))) throw new Error('Invalid stored branding.');
        updates.branding = { ...stored, ...branding };
      }

      let result;
      
      if (!existingSettings) {
        // Create new settings record if it doesn't exist
        console.log(`[SiteSettings] 🆕 Creating new settings record for site: ${site_id}`);
        const { data, error } = await supabaseAdmin
          .from('settings')
          .insert({
            site_id,
            ...updates
          })
          .select()
          .single();
          
        if (error) {
          console.error(`[SiteSettings] ❌ Error creating settings:`, error);
          throw new Error(`Failed to create settings: ${error.message}`);
        }
        result = data;
      } else {
        // Update existing settings record
        console.log(`[SiteSettings] 📝 Updating existing settings record: ${existingSettings.id}`);
        
        let write = supabaseAdmin.from('settings').update(updates).eq('site_id', site_id);
        // A concurrent settings edit must not be overwritten by the snapshot we just merged.
        if (branding) {
          write = existingSettings.updated_at == null
            ? write.is('updated_at', null)
            : write.eq('updated_at', existingSettings.updated_at);
        }
        const { data, error } = await write.select().single();
        if (branding && error?.code === 'PGRST116') throw new Error('Settings changed. Read them again before retrying.');
          
        if (error) {
          console.error(`[SiteSettings] ❌ Error updating settings:`, error);
          throw new Error(`Failed to update settings: ${error.message}`);
        }
        result = data;
      }

      console.log(`[SiteSettings] ✅ Settings updated successfully`);
      await refreshSiteConfigurationCaches(site_id, result);
      await deleteRedisKeys(`cache:email-token-encrypted:${site_id}`);
      await trySyncConnectedCustomerSupportVoiceAgent(site_id);
      
      return {
        success: true,
        updated: true,
        message: 'Settings updated successfully',
        updated_fields: Object.keys(updates)
      };
    }

    return {
      success: false,
      message: 'Invalid action provided. Must be "get" or "update"'
    };
    
  } catch (error: any) {
    console.error(`[SiteSettings] ❌ Unexpected error:`, error);
    return {
      success: false,
      updated: false,
      message: error.message || 'An unexpected error occurred',
      error: error
    };
  }
}

