//! In its own test binary: the allocator below counts every allocation in the process.

use std::alloc::{GlobalAlloc, Layout, System};
use std::io::Write;
use std::sync::atomic::{AtomicUsize, Ordering};

use feedback_domain::SafeRelativePath;
use feedback_resolvers::extract_pdf_annotations_from_bytes;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use lopdf::{dictionary, Document, Object, Stream};

struct PeakCounting;

static CURRENT: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for PeakCounting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let now = CURRENT.fetch_add(layout.size(), Ordering::SeqCst) + layout.size();
        PEAK.fetch_max(now, Ordering::SeqCst);
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        CURRENT.fetch_sub(layout.size(), Ordering::SeqCst);
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: PeakCounting = PeakCounting;

/// `pages` pages that all show one Flate content stream of about `content_mib` MiB of text, each
/// with one sticky note.
fn pdf_sharing_one_large_content_stream(pages: usize, content_mib: usize) -> Vec<u8> {
    let mut content = ZlibEncoder::new(Vec::new(), Compression::best());
    content.write_all(b"BT /F1 12 Tf 72 700 Td\n").unwrap();
    let chunk = b"(word) Tj\n".repeat(1 << 10);
    for _ in 0..(content_mib << 20) / chunk.len() {
        content.write_all(&chunk).unwrap();
    }
    content.write_all(b"ET\n").unwrap();

    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let content_id = doc.add_object(Stream::new(
        dictionary! { "Filter" => "FlateDecode" },
        content.finish().unwrap(),
    ));
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica",
    });
    let kids: Vec<Object> = (0..pages)
        .map(|i| {
            let note = doc.add_object(dictionary! {
                "Type" => "Annot",
                "Subtype" => "Text",
                "Rect" => vec![72.into(), 500.into(), 96.into(), 524.into()],
                "Contents" => Object::string_literal(format!("Note {i}")),
            });
            doc.add_object(dictionary! {
                "Type" => "Page",
                "Parent" => pages_id,
                "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
                "Resources" => dictionary! { "Font" => dictionary! { "F1" => font_id } },
                "Contents" => content_id,
                "Annots" => vec![note.into()],
            })
            .into()
        })
        .collect();
    doc.objects.insert(
        pages_id,
        dictionary! { "Type" => "Pages", "Count" => pages as i64, "Kids" => kids }.into(),
    );
    let catalog_id = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => pages_id });
    doc.trailer.set("Root", catalog_id);
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

#[test]
fn pages_sharing_a_huge_content_stream_are_scanned_within_a_memory_budget() {
    let pages = 64;
    let pdf = pdf_sharing_one_large_content_stream(pages, 8);
    let rel = SafeRelativePath::new("bomb.pdf").unwrap();

    let before = CURRENT.load(Ordering::SeqCst);
    PEAK.store(before, Ordering::SeqCst);
    let extracted = extract_pdf_annotations_from_bytes(&rel, &pdf).unwrap();
    let peak = PEAK.load(Ordering::SeqCst) - before;

    assert_eq!(extracted.len(), pages);
    assert!(peak < 64 << 20, "scan used {peak} bytes");
}
