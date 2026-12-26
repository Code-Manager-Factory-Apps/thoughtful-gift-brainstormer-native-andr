//! Export command contract for the native share extension.
//!
//! The app host registers `share_shortlist` and delegates the rendered PDF to the
//! platform share adapter in `app/native-share`. This module owns only the
//! validated projection so personal notes cannot be serialized by accident.

use serde::{Deserialize, Serialize};

pub const ROUGH_PRICE_NOTICE: &str = "Price ranges are rough estimates. Please check availability yourself.";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintableGift {
    pub title: String,
    pub reason: String,
    pub category: String,
    pub minimum_price_pence: u32,
    pub maximum_price_pence: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrintableShortlist {
    pub heading: String,
    pub created_at: String,
    pub items: Vec<PrintableGift>,
}

impl PrintableShortlist {
    /// Validate bounds before handing content to a native PDF renderer.
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.items.len() > 500 {
            return Err("Shortlist is too large to export");
        }
        if self.heading.trim().is_empty() || self.heading.len() > 160 {
            return Err("Invalid export heading");
        }
        for item in &self.items {
            if item.title.trim().is_empty() || item.title.len() > 300 || item.reason.len() > 4000 {
                return Err("Invalid gift text");
            }
            if item.minimum_price_pence > item.maximum_price_pence {
                return Err("Invalid price range");
            }
            if !matches!(item.category.as_str(), "practical" | "experience" | "handmade" | "sentimental" | "next-step") {
                return Err("Invalid gift category");
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ShareOutcome {
    Shared,
    Cancelled,
}

/// Tauri command hosts pass their OS PDF share adapter here after decoding the DTO.
/// The adapter receives only a validated shortlist, never a board or personal notes.
pub fn share_shortlist<F>(shortlist: PrintableShortlist, show_native_share: F) -> Result<ShareOutcome, &'static str>
where
    F: FnOnce(&PrintableShortlist, &str) -> Result<ShareOutcome, &'static str>,
{
    shortlist.validate()?;
    show_native_share(&shortlist, ROUGH_PRICE_NOTICE)
}
