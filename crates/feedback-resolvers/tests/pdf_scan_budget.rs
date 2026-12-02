//! In its own test binary: the allocator below counts every allocation in the process.

use std::alloc::{GlobalAlloc, Layout, System};
use std::io::Write;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

use feedback_domain::SafeRelativePath;
use feedback_resolvers::{extract_pdf_annotations_from_bytes, visit_pdf_page_texts};
use flate2::write::ZlibEncoder;
use flate2::Compression;
use lopdf::{dictionary, Document, Object, Stream};

struct PeakCounting;

static CURRENT: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);
static MEASURING: Mutex<()> = Mutex::new(());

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

/// `f`'s result and the most memory it held at once. Measurements run one at a time.
fn peak_during<T>(f: impl FnOnce() -> T) -> (T, usize) {
    let _serial = MEASURING
        .lock()
        .unwrap_or_else(|poison| poison.into_inner());
    let before = CURRENT.load(Ordering::SeqCst);
    PEAK.store(before, Ordering::SeqCst);
    let out = f();
    (out, PEAK.load(Ordering::SeqCst) - before)
}

fn flate(chunks: impl IntoIterator<Item = Vec<u8>>) -> Vec<u8> {
    let mut out = ZlibEncoder::new(Vec::new(), Compression::best());
    for chunk in chunks {
        out.write_all(&chunk).unwrap();
    }
    out.finish().unwrap()
}

/// A PDF of `pages` pages that all show the stream `content` with font `F1`, Helvetica with the
/// CMap `to_unicode`, each page with one sticky note.
fn pdf_with_pages(pages: usize, content: Stream, to_unicode: Option<&[u8]>) -> Vec<u8> {
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let content_id = doc.add_object(content);
    let mut font =
        dictionary! { "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica" };
    if let Some(cmap) = to_unicode {
        font.set(
            "ToUnicode",
            doc.add_object(Stream::new(dictionary! {}, cmap.to_vec())),
        );
    }
    let font_id = doc.add_object(font);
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

/// `pages` pages that all show one Flate content stream of about `content_mib` MiB of text.
fn pdf_sharing_one_large_content_stream(pages: usize, content_mib: usize) -> Vec<u8> {
    let chunk = b"(word) Tj\n".repeat(1 << 10);
    let body = (0..(content_mib << 20) / chunk.len()).map(|_| chunk.clone());
    let content = flate(
        std::iter::once(b"BT /F1 12 Tf 72 700 Td\n".to_vec())
            .chain(body)
            .chain(std::iter::once(b"ET\n".to_vec())),
    );
    pdf_with_pages(
        pages,
        Stream::new(dictionary! { "Filter" => "FlateDecode" }, content),
        None,
    )
}

#[test]
fn pages_sharing_a_huge_content_stream_are_scanned_within_a_memory_budget() {
    let pages = 64;
    let pdf = pdf_sharing_one_large_content_stream(pages, 8);
    let rel = SafeRelativePath::new("bomb.pdf").unwrap();

    let (extracted, peak) = peak_during(|| extract_pdf_annotations_from_bytes(&rel, &pdf));

    assert_eq!(extracted.unwrap().len(), pages);
    assert!(peak < 64 << 20, "scan used {peak} bytes");
}

#[test]
fn page_texts_of_pages_sharing_a_huge_content_stream_are_read_within_a_memory_budget() {
    let pages = 64;
    let pdf = pdf_sharing_one_large_content_stream(pages, 8);

    let mut visited = 0;
    let (result, peak) = peak_during(|| visit_pdf_page_texts(&pdf, |_, _| visited += 1));

    assert!(result.is_ok());
    assert_eq!(visited, pages);
    assert!(peak < 64 << 20, "reading page texts used {peak} bytes");
}

#[test]
fn a_font_cmap_with_a_huge_code_range_does_not_expand_in_memory() {
    let cmap = b"/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CMapName /Bomb def
/CMapType 2 def
1 beginbfrange
<000000> <1FFFFF> <0041>
endbfrange
endcmap
CMapName currentdict /CMap defineresource pop
end
end
";
    let content = Stream::new(
        dictionary! {},
        b"BT /F1 12 Tf 72 700 Td (word) Tj ET".to_vec(),
    );
    let pdf = pdf_with_pages(1, content, Some(cmap));
    let rel = SafeRelativePath::new("cmap.pdf").unwrap();

    let (extracted, peak) = peak_during(|| extract_pdf_annotations_from_bytes(&rel, &pdf));

    assert_eq!(extracted.unwrap().len(), 1);
    assert!(peak < 8 << 20, "scan used {peak} bytes");
}

#[test]
fn a_huge_object_stream_is_not_decompressed_while_loading() {
    let padding = (0..24).map(|_| vec![b' '; 1 << 20]);
    let objects = flate(std::iter::once(b"2 0 null".to_vec()).chain(padding));
    // Written by hand: lopdf regenerates object streams when it saves.
    let mut pdf = b"%PDF-1.5
"
    .to_vec();
    let offset = pdf.len();
    write!(
        pdf,
        "1 0 obj
<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length {} >>
stream
",
        objects.len()
    )
    .unwrap();
    pdf.extend_from_slice(&objects);
    let xref = pdf.len()
        + b"
endstream
endobj
"
        .len();
    write!(
        pdf,
        "
endstream
endobj
xref
0 2
0000000000 65535 f 
{offset:010} 00000 n 
         trailer
<< /Size 2 >>
startxref
{xref}
%%EOF
"
    )
    .unwrap();
    let rel = SafeRelativePath::new("objstm.pdf").unwrap();

    let (_, peak) = peak_during(|| extract_pdf_annotations_from_bytes(&rel, &pdf));

    assert!(peak < 32 << 20, "loading used {peak} bytes");
}
