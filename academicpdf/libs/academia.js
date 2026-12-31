/**
 * Academia.edu Download Logic
 * Integrated into browser extension
 */

const AcademiaLogic = {
    parsePaper: async (url) => {
        const response = await fetch('https://downacademia.net/api/parse_paper', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url }),
        });
        if (!response.ok) throw new Error(`Academia API error: ${response.status}`);
        const data = await response.json();
        if (!data.success) throw new Error(data.message || 'Parse failed');
        return data.data; // contains title and documentId
    },

    updateFormat: async (docId, format = 'pdf') => {
        try {
            await fetch('https://downacademia.net/api/update_format', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ documentId: String(docId), format }),
            });
        } catch (e) {
            // Non-fatal: continue polling even if update_format fails
        }
    },

    checkStatus: async (docId) => {
        const response = await fetch(`https://downacademia.net/api/check_status?id=${encodeURIComponent(docId)}`);
        if (!response.ok) throw new Error(`Status check failed: ${response.status}`);
        const data = await response.json();
        return data;
    },

    pollForDownloadUrl: async (docId) => {
        for (let i = 0; i < 20; i++) {
            const statusData = await AcademiaLogic.checkStatus(docId);
            const status = statusData.data?.status;
            if (statusData.success && status === 'completed') {
                let fileUrl = statusData.data.file?.url || '';
                if (fileUrl && fileUrl.includes('/writable/uploads/')) {
                    fileUrl = fileUrl.replace('/writable/uploads/', '/downloads/');
                }
                if (!fileUrl) {
                    throw new Error('Download URL missing from server response');
                }
                return fileUrl;
            }
            if (status === 'failed' || status === 'error') {
                throw new Error(statusData.message || 'Server failed to process document');
            }
            await new Promise((r) => setTimeout(r, 2000));
        }
        throw new Error('Download timed out');
    },

    triggerDownload: (url, filename) => {
        return new Promise((resolve) => {
            chrome.runtime.sendMessage({
                action: "force_download",
                url: url,
                docName: filename
            }, (response) => {
                resolve(response || { success: false, error: "No response from background" });
            });
        });
    }
};

window.AcademiaLogic = AcademiaLogic;
