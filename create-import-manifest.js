const fs = require('fs');
const path = require('path');
const csv = require('csv-parser');

// ==================================================================
// ✅ CONFIGURATION
// ==================================================================
const CONFIG = {
    mappers: {
        deals: path.join(__dirname, 'maps', 'deal-mapper.csv') // Your updated deals mapper
    },
    salesforce: {
        attachments: path.join(__dirname, '..', 'CSV', 'Attachment.csv'),
        contentVersion: path.join(__dirname, '..', 'CSV', 'ContentVersion.csv'),
        contentDocLink: path.join(__dirname, '..', 'CSV', 'ContentDocumentLink.csv'),
        // Used to attach files that sit on a Quote to the Quote's deal
        quotes: path.join(__dirname, '..', 'CSV', 'Quote.csv')
    },
    files: {
        attachments: path.join(__dirname, '..', 'Attachments'),
        contentVersion: path.join(__dirname, '..', 'ContentVersion')
    },
    outputDir: __dirname
};
// ==================================================================

async function readCsv(filePath) {
    const results = [];
    return new Promise((resolve, reject) => {
        fs.createReadStream(filePath)
            .pipe(csv())
            .on('data', (data) => results.push(data))
            .on('end', () => resolve(results))
            .on('error', reject);
    });
}

async function loadMappers() {
    console.log('📖 Loading ID mapper files...');
    // A mapper that is commented out in CONFIG is skipped, so no files are attached to that object type.
    const readMapper = (filePath) => filePath ? readCsv(filePath) : Promise.resolve([]);
    const [companyData, contactData, dealData] = await Promise.all([
        readMapper(CONFIG.mappers.companies),
        readMapper(CONFIG.mappers.contacts),
        readMapper(CONFIG.mappers.deals)
    ]);

    const sfToHsIdMap = {
        '001': new Map(), // Account / Company
        '003': new Map(), // Contact
        '00Q': new Map(), // Lead
        '006': new Map()  // Opportunity / Deal
    };

    for (const row of companyData) {
        if (row['SF ID']) sfToHsIdMap['001'].set(row['SF ID'], row['Record ID']);
    }
    for (const row of contactData) {
        const hsId = row['Record ID'];
        const sfContactId = row['SF ID'] || row['SF Contact ID'];
        if (sfContactId) sfToHsIdMap['003'].set(sfContactId, hsId);
        if (row['SF Lead ID']) sfToHsIdMap['00Q'].set(row['SF Lead ID'], hsId);
    }
    
    // ✅ NEW: Simplified deal mapping logic
    for (const row of dealData) {
        // The script checks for 'sf_id' or 'SF ID' to be safe.
        // Please confirm this matches your actual column header.
        const sfDealId = row['sf_id'] || row['SF ID'];
        if (sfDealId) {
             sfToHsIdMap['006'].set(sfDealId, row['Record ID']);
        }
    }
    
    console.log(`   - Loaded ${sfToHsIdMap['001'].size} company mappings.`);
    console.log(`   - Loaded ${sfToHsIdMap['003'].size} contact mappings.`);
    console.log(`   - Loaded ${sfToHsIdMap['00Q'].size} lead mappings.`);
    console.log(`   - Loaded ${sfToHsIdMap['006'].size} deal mappings.`);
    return sfToHsIdMap;
}

async function processFiles(dataType, sfData, sfToHsIdMap, manifest) {
    console.log(`🔎 Processing ${dataType}...`);
    // This map now includes '006' for direct lookup
    const prefixMap = { '001': 'companies', '003': 'contacts', '00Q': 'contacts', '006': 'deals' };
    // Skip a file already added to the same record (e.g. linked to both a deal and that deal's quote)
    const seen = new Set();

    for (const record of sfData) {
        let parentId = (dataType === 'Attachments') ? record.ParentId : record.LinkedEntityId;
        if (!parentId) continue;

        let prefix = parentId.substring(0, 3);
        let objectType = prefixMap[prefix];
        
        // The complex, multi-step deal lookup is no longer needed.
        // This generic block now handles all object types, including deals.
        if (objectType && sfToHsIdMap[prefix]?.has(parentId)) {
            const hubspotId = sfToHsIdMap[prefix].get(parentId);
            const fileId = (dataType === 'Attachments') ? record.Id : record.VersionId;
            const filename = (dataType === 'Attachments') ? record.Name : record.Title;
            const fileLocation = (dataType === 'Attachments') ? CONFIG.files.attachments : CONFIG.files.contentVersion;

            const key = `${objectType}|${hubspotId}|${fileId}`;
            if (seen.has(key)) continue;
            seen.add(key);

            manifest[objectType].push({
                hubspot_id: hubspotId,
                original_sf_id: parentId,
                salesforce_file_id: fileId,
                file_location: fileLocation.replace(/\\/g, '/'),
                original_filename: filename,
                // Salesforce exports dates in UTC, e.g. "2019-07-24 03:13:45"
                created_date: record.CreatedDate
            });
        }
    }
}

async function main() {
    const sfToHsIdMap = await loadMappers();
    
    const fileManifest = { companies: [], contacts: [], deals: [] };
    
    // Process Attachments
    const attachments = await readCsv(CONFIG.salesforce.attachments);
    await processFiles('Attachments', attachments, sfToHsIdMap, fileManifest);

    // Process ContentVersions
    const [links, versions, quotes] = await Promise.all([
        readCsv(CONFIG.salesforce.contentDocLink),
        readCsv(CONFIG.salesforce.contentVersion),
        readCsv(CONFIG.salesforce.quotes)
    ]);
    const quoteToOpp = new Map(quotes.map(q => [q.Id, q.OpportunityId]));

    // A document can be linked to several records (owner, account, deals, quotes), so keep every link.
    // A link to a Quote (0Q0) is redirected to the Quote's Opportunity.
    const docLinkMap = new Map();
    for (const l of links) {
        let entityId = l.LinkedEntityId;
        if (entityId?.startsWith('0Q0')) entityId = quoteToOpp.get(entityId);
        if (!entityId) continue;
        if (!docLinkMap.has(l.ContentDocumentId)) docLinkMap.set(l.ContentDocumentId, []);
        docLinkMap.get(l.ContentDocumentId).push(entityId);
    }

    // One row per (latest version, linked record)
    const latestVersions = versions
        .filter(v => v.IsLatest === '1' && v.FileType !== 'SNOTE')
        .flatMap(v => (docLinkMap.get(v.ContentDocumentId) || [])
            .map(entityId => ({ ...v, VersionId: v.Id, LinkedEntityId: entityId })));
    await processFiles('ContentVersions', latestVersions, sfToHsIdMap, fileManifest);

    console.log('\n----------------------------------------');
    console.log('✨ Manifest Generation Complete!');

    for (const [objectType, data] of Object.entries(fileManifest)) {
        if (data.length > 0) {
            const outputPath = path.join(CONFIG.outputDir, `${objectType}_manifest.json`);
            await fs.promises.writeFile(outputPath, JSON.stringify(data, null, 2));
            console.log(`   - ✅ Wrote ${data.length} file entries to ${outputPath}`);
        } else {
            console.log(`   - ℹ️ No files found for ${objectType}.`);
        }
    }
    console.log('----------------------------------------');
}

main().catch(console.error);
