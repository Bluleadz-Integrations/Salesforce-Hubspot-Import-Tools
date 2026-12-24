const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const axios = require('axios');
const FormData = require('form-data');

// ==================================================================
// ✅ CONFIGURATION
// ==================================================================
const CONFIG = {
    // Read from DRY_RUN in .env. Defaults to true; only an explicit "false" performs the actual import.
    // START WITH true to ensure everything is found correctly.
    DRY_RUN: (process.env.DRY_RUN || 'true').trim().toLowerCase() !== 'false',
    
    // Path to the folder containing your JSON manifest files
    manifestsDir: __dirname,

    // Delay in milliseconds between processing each file to avoid hitting API rate limits.
    // 200ms is safe for a standard free/starter account (5 requests/second).
    apiDelay: 200 
};
// ==================================================================

// Pre-configured axios instance for HubSpot API calls
const hubspotApi = axios.create({
    baseURL: 'https://api.hubapi.com',
    headers: {
        'Authorization': `Bearer ${process.env.HUBSPOT_API_KEY}`
    }
});

/**
 * Formats an API error for logging, including all nested details (e.g. errors[].context),
 * which console.error would otherwise collapse to [Object].
 */
function formatApiError(error) {
    const data = error.response?.data;
    if (!data) return error.message;
    const status = error.response.status ? `HTTP ${error.response.status} ` : '';
    return status + (typeof data === 'string' ? data : JSON.stringify(data, null, 2));
}

/**
 * Finds the full, renamed filename in a directory that ends with a given Salesforce ID.
 * Renamed files look like "Title -- ID.ext", so the extension is ignored when matching.
 * @param {string} dirPath The directory to search.
 * @param {string} sfFileId The 18-character Salesforce ID suffix.
 * @returns {string|null} The full filename or null if not found.
 */
async function findFileById(dirPath, sfFileId) {
    try {
        const files = await fs.promises.readdir(dirPath);
        const foundFile = files.find(file => path.parse(file).name.endsWith(sfFileId));
        return foundFile ? path.join(dirPath, foundFile) : null;
    } catch (error) {
        console.error(`   - ❌ Error reading directory ${dirPath}`, error);
        return null;
    }
}

/**
 * Uploads a single file to the HubSpot File Manager API.
 * @param {string} fullFilePath The absolute or relative path to the file.
 * @returns {string|null} The HubSpot ID of the uploaded file, or null on failure.
 */
async function uploadFileToHubSpot(fullFilePath) {
    const fileName = path.basename(fullFilePath);
    const form = new FormData();
    form.append('file', fs.createReadStream(fullFilePath));
    // folderPath is its own form field, not part of options
    form.append('folderPath', '/salesforce_import'); // All files will go into this folder in HS
    const options = {
        access: 'PRIVATE',
        overwrite: false
    };
    form.append('options', JSON.stringify(options));

    try {
        const response = await hubspotApi.post('/files/2026-03/files', form, {
            headers: form.getHeaders()
        });
        console.log(`   - ✅ Uploaded "${fileName}". HS File ID: ${response.data.id}`);
        return response.data.id;
    } catch (error) {
        console.error(`   - ❌ Failed to upload "${fileName}":`, formatApiError(error));
        return null;
    }
}

/**
 * Converts a Salesforce export date ("2019-07-24 03:13:45", UTC) to epoch milliseconds.
 * @returns {number|null} null if the date is missing or can't be parsed.
 */
function toTimestamp(sfDate) {
    if (!sfDate) return null;
    const ms = Date.parse(sfDate.trim().replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(sfDate) ? '' : 'Z'));
    return Number.isNaN(ms) ? null : ms;
}

// Cache of note -> object association type IDs, looked up once per object type
const noteAssociationTypeIds = new Map();

/**
 * Looks up the HubSpot-defined association type ID for note -> objectType
 * (e.g. 202 for contacts, 190 for companies, 214 for deals). Works for custom objects too.
 * @param {string} hubspotObjectType e.g. 'contacts', 'deals', or a custom object type ID like '2-1234567'.
 * @returns {Promise<number|null>} null if the lookup fails.
 */
async function getNoteAssociationTypeId(hubspotObjectType) {
    if (noteAssociationTypeIds.has(hubspotObjectType)) return noteAssociationTypeIds.get(hubspotObjectType);

    try {
        const response = await hubspotApi.get(`/crm/v4/associations/notes/${hubspotObjectType}/labels`);
        const results = response.data.results || [];
        // Prefer the default (unlabeled) HubSpot-defined association
        const match = results.find(r => r.category === 'HUBSPOT_DEFINED' && !r.label)
            || results.find(r => r.category === 'HUBSPOT_DEFINED')
            || results[0];
        const typeId = match ? match.typeId : null;
        if (!typeId) console.error(`   - ❌ No note association type found for ${hubspotObjectType}.`);
        noteAssociationTypeIds.set(hubspotObjectType, typeId);
        return typeId;
    } catch (error) {
        console.error(`   - ❌ Failed to look up note association type for ${hubspotObjectType}:`, formatApiError(error));
        return null;
    }
}

/**
 * Attaches a HubSpot file to a CRM record by creating a note with the CRM 2026-03 Notes API.
 * @param {string} hubspotObjectType e.g., 'contacts', 'companies', 'deals'
 * @param {string} hubspotObjectId The ID of the contact, company, deal, or other record.
 * @param {string} hubspotFileId The ID of the file from the HubSpot File Manager.
 * @param {object} fileManifestEntry The original manifest entry for metadata.
 */
async function attachFileToRecord(hubspotObjectType, hubspotObjectId, hubspotFileId, fileManifestEntry) {
    const associationTypeId = await getNoteAssociationTypeId(hubspotObjectType);
    if (!associationTypeId) {
        console.error(`   - ❌ Failed to attach file to ${hubspotObjectId}: no association type for ${hubspotObjectType}.`);
        return;
    }

    const noteData = {
        properties: {
            // Date the note with the original Salesforce upload date, not the import date.
            // hs_timestamp is required, so fall back to now if the date is missing.
            hs_timestamp: toTimestamp(fileManifestEntry.created_date) ?? Date.now(),
            hs_note_body: `Attached file migrated from Salesforce: ${fileManifestEntry.original_filename}`,
            hs_attachment_ids: String(hubspotFileId)
        },
        associations: [{
            to: { id: hubspotObjectId },
            types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId }]
        }]
    };

    try {
        const response = await hubspotApi.post('/crm/objects/2026-03/notes', noteData);
        console.log(`   - ✅ Attached file to ${hubspotObjectType} ID ${hubspotObjectId} (note ${response.data.id})`);
    } catch (error) {
        console.error(`   - ❌ Failed to attach file to ${hubspotObjectId}:`, formatApiError(error));
    }
}

async function main() {
    if (!process.env.HUBSPOT_API_KEY) {
        console.error('❌ CRITICAL ERROR: HUBSPOT_API_KEY not found in .env file. Please complete the setup steps.');
        return;
    }
    
    if (CONFIG.DRY_RUN) {
        console.log('\n================================================');
        console.log('              - - - DRY RUN - - -');
        console.log('   No files will be uploaded or attached.');
        console.log('================================================\n');
    }

    // type: the manifest name. hsObjectType: the HubSpot object the notes are associated with.
    // If contracts were imported into a custom object, set its object type ID here (e.g. '2-1234567').
    const objectTypes = [
        { type: 'contacts', hsObjectType: 'contacts' },
        { type: 'companies', hsObjectType: 'companies' },
        { type: 'deals', hsObjectType: 'deals' },
        { type: 'contracts', hsObjectType: 'contracts' },
    ];

    for (const { type, hsObjectType } of objectTypes) {
        const manifestPath = path.join(CONFIG.manifestsDir, `${type}_manifest.json`);
        let manifestData;
        try {
            const fileContent = await fs.promises.readFile(manifestPath, 'utf8');
            manifestData = JSON.parse(fileContent);
            console.log(`\nProcessing ${manifestData.length} files for ${type}...`);
        } catch (error) {
            console.log(`\nℹ️ No manifest file found for ${type} at ${manifestPath}. Skipping.`);
            continue;
        }

        for (const fileEntry of manifestData) {
            console.log(`\n[1/3] Finding file for SF ID: ${fileEntry.salesforce_file_id}`);
            const fullFilePath = await findFileById(fileEntry.file_location, fileEntry.salesforce_file_id);

            if (!fullFilePath) {
                console.log(`   - ⚠️  Could not find a renamed file for ID ${fileEntry.salesforce_file_id} in ${fileEntry.file_location}. Skipping.`);
                continue;
            }
            console.log(`   - ✅ Found file: ${path.basename(fullFilePath)}`);

            if (CONFIG.DRY_RUN) {
                console.log(`   - [DRY RUN] Would upload this file from SF Object ${fileEntry.original_sf_id}.`);
                console.log(`   - [DRY RUN] Would attach to ${type} ID ${fileEntry.hubspot_id}, dated ${fileEntry.created_date || 'import time (no date in manifest)'}.`);
            } else {
                console.log(`[2/3] Uploading file...`);
                const hubspotFileId = await uploadFileToHubSpot(fullFilePath);

                if (hubspotFileId) {
                    console.log(`[3/3] Attaching file...`);
                    await attachFileToRecord(hsObjectType,fileEntry.hubspot_id, hubspotFileId, fileEntry);
                }
            }
            
            // Wait to avoid hitting API rate limits
            await new Promise(resolve => setTimeout(resolve, CONFIG.apiDelay));
        }
    }
    
    console.log('\n----------------------------------------');
    console.log('✨ Import script finished!');
    console.log('----------------------------------------');
}

main().catch(console.error);
