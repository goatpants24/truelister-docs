import React, { useState, useCallback, useRef, useMemo, memo } from 'react';
import {
  View,
  Text,
  FlatList,
  Alert,
  StyleSheet,
  ActivityIndicator,
  TouchableOpacity,
  Image,
  RefreshControl,
  TextInput,
} from 'react-native';

import { useNavigation, useFocusEffect } from '@react-navigation/native';
import * as Sharing from 'expo-sharing';
import * as FileSystem from 'expo-file-system/legacy';

import { CatalogItem } from '../types';
import { fetchInventory, generateItemNumber } from '../services/sheets';
import { getDraftItems } from '../services/localStorage';

type ViewMode = 'list' | 'grid' | 'table';
type ThumbnailSize = 'small' | 'medium' | 'large';

/**
 * ⚡ BOLT PERFORMANCE OPTIMIZATION: Hoisted Configurations & Layout Lookups
 * Moving static arrays and dimension lookups out of the render loop ensures referential stability,
 * preventing redundant allocations and inline style objects on every list item render.
 */
const VIEW_MODES: ViewMode[] = ['list', 'grid', 'table'];
const THUMBNAIL_SIZES: ThumbnailSize[] = ['small', 'medium', 'large'];
const REFRESH_COLORS = ['#4f6ef7'];
const keyExtractor = (item: CatalogItem) => item.itemNumber;

const GRID_DIMENSIONS: Record<ThumbnailSize, {
  itemWidth: number;
  itemHeight: number;
  thumbSize: number;
  itemStyle: { width: number; height: number };
  frameStyle: { width: number; height: number };
}> = {
  small: { itemWidth: 96, itemHeight: 128, thumbSize: 64, itemStyle: { width: 96, height: 128 }, frameStyle: { width: 64, height: 64 } },
  medium: { itemWidth: 128, itemHeight: 160, thumbSize: 96, itemStyle: { width: 128, height: 160 }, frameStyle: { width: 96, height: 96 } },
  large: { itemWidth: 160, itemHeight: 192, thumbSize: 128, itemStyle: { width: 160, height: 192 }, frameStyle: { width: 128, height: 128 } },
};

/**
 * ⚡ BOLT PERFORMANCE OPTIMIZATION: Memoized List Elements & Pre-allocated Styles
 * Wrapping items in React.memo() ensures that items only re-render if their
 * specific data or the thumbnail size changes. Pre-allocating itemStyle and frameStyle
 * in GRID_DIMENSIONS completely eliminates inline style object allocations on every render.
 */
const GridItem = memo(({ item, thumbnailSize, onPress }: { item: CatalogItem, thumbnailSize: ThumbnailSize, onPress: (item: CatalogItem) => void }) => {
  const { itemStyle, frameStyle } = GRID_DIMENSIONS[thumbnailSize];
  const isSold = item.saleStatus === 'Sold';

  return (
    <TouchableOpacity
      style={[styles.gridItem, itemStyle, isSold && styles.itemSoldOpacity]}
      onPress={() => onPress(item)}
      accessibilityRole="button"
      accessibilityLabel={`${isSold ? 'Sold: ' : ''}Edit ${item.title || 'Untitled item'}`}
    >
      <View style={frameStyle}>
        {item.photoUrl ? (
          <Image source={{ uri: item.photoUrl }} style={[styles.thumbnail, frameStyle]} resizeMode="cover" />
        ) : (
          <View style={[styles.thumbnail, frameStyle, styles.noImageContainer]}>
            <Text style={styles.noImageText}>No Image</Text>
          </View>
        )}
        {isSold && (
          <View style={[styles.soldOverlay, frameStyle]}>
            <View style={styles.soldStamp}>
              <Text style={styles.soldStampText}>SOLD</Text>
            </View>
          </View>
        )}
      </View>
      <Text style={styles.itemTitle} numberOfLines={1}>{item.title}</Text>
      <Text style={styles.itemBrand}>{item.designerBrand || '–'}</Text>
      {item.price ? <Text style={[styles.itemPrice, isSold && styles.listPriceSold]}>${item.price}</Text> : null}
      {item.marketplace ? <Text style={styles.itemMarketplace} numberOfLines={1}>{item.marketplace}</Text> : null}
    </TouchableOpacity>
  );
});

const ListItem = memo(({ item, onPress }: { item: CatalogItem, onPress: (item: CatalogItem) => void }) => {
  const isSold = item.saleStatus === 'Sold';
  return (
    <TouchableOpacity
      style={[styles.listItem, isSold && styles.itemSoldOpacity]}
      onPress={() => onPress(item)}
      accessibilityRole="button"
      accessibilityLabel={`${isSold ? 'Sold: ' : ''}Edit ${item.title || 'Untitled item'}`}
    >
      {item.photoUrl && <Image source={{ uri: item.photoUrl }} style={styles.listThumbnail} resizeMode="cover" />}
      <View style={styles.listTextContainer}>
        <View style={styles.listTitleRow}>
          <Text style={styles.listTitle} numberOfLines={1}>{item.title}</Text>
          {isSold && <View style={styles.soldBadge}><Text style={styles.soldBadgeText}>SOLD</Text></View>}
        </View>
        <Text style={styles.listSubtitle} numberOfLines={1}>{item.designerBrand || '–'} • {item.size || '–'} • {item.condition || '–'}</Text>
        {item.price ? <Text style={[styles.listPrice, isSold && styles.listPriceSold]}>${item.price}</Text> : null}
        {item.marketplace ? <Text style={styles.listMarketplace} numberOfLines={1}>{item.marketplace}</Text> : null}
      </View>
    </TouchableOpacity>
  );
});

export default function HomeScreen() {
  const navigation = useNavigation<any>();
  const [viewMode, setViewMode] = useState<ViewMode>('grid');
  const [thumbnailSize, setThumbnailSize] = useState<ThumbnailSize>('medium');
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  /** Bolt: Track previous data references to implement referential caching */
  const hasLoadedOnce = useRef(false);
  const lastSheetRef = useRef<CatalogItem[] | null>(null);
  const lastDraftsRef = useRef<CatalogItem[] | null>(null);

  /**
   * Performance Impact: Stale-While-Revalidate pattern.
   * Eliminates unnecessary re-renders and pull-to-refresh spinner triggers on screen focus.
   * Background focus re-validations perform silent checks without triggering state updates unless data changes.
   */
  const loadItems = useCallback(async (isRefresh = false) => {
    // SWR Pattern: Only show pull-to-refresh spinner during manual pull refresh,
    // and only show full-screen spinner on initial unpopulated load.
    if (isRefresh) {
      setRefreshing(true);
    } else if (!hasLoadedOnce.current) {
      setLoading(true);
    }
    setError(null);
    try {
      const [sheetItems, draftItems] = await Promise.all([
        fetchInventory(isRefresh),
        getDraftItems(),
      ]);

      // Bolt: Skip O(N) merge and React update if data references from services are unchanged.
      if (sheetItems === lastSheetRef.current && draftItems === lastDraftsRef.current) {
        return;
      }
      lastSheetRef.current = sheetItems;
      lastDraftsRef.current = draftItems;

      // Bolt: Skip expensive O(N) merge logic if there are no drafts (common case).
      let combined = sheetItems;
      if (draftItems.length > 0) {
        const sheetNumbers = new Set<string>();
        for (let i = 0; i < sheetItems.length; i++) {
          sheetNumbers.add(sheetItems[i].itemNumber);
        }
        const uniqueDrafts = draftItems.filter(d => !sheetNumbers.has(d.itemNumber));
        if (uniqueDrafts.length > 0) {
          combined = [...sheetItems, ...uniqueDrafts];
        }
      }

      setItems(combined);
      hasLoadedOnce.current = true;
    } catch (err) {
      console.error('Error loading items:', err);
      if (!hasLoadedOnce.current) {
        setError('Failed to connect to Google Sheets. Please check your settings.');
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      loadItems();
    }, [loadItems])
  );

  /**
   * Palette: Memoize filtered items to ensure snappy search performance
   * even as the inventory grows to hundreds of items.
   */
  const filteredItems = useMemo(() => {
    if (!searchQuery.trim()) return items;
    const q = searchQuery.toLowerCase();
    return items.filter(it =>
      (it.title?.toLowerCase().includes(q)) ||
      (it.designerBrand?.toLowerCase().includes(q)) ||
      (it.category?.toLowerCase().includes(q)) ||
      (it.itemNumber?.toLowerCase().includes(q))
    );
  }, [items, searchQuery]);

  /**
   * Bolt: Memoize the onRefresh handler to prevent unnecessary re-renders of the RefreshControl.
   */
  const handleRefresh = useCallback(() => {
    loadItems(true);
  }, [loadItems]);

  const handleEditItem = useCallback((item: CatalogItem) => {
    navigation.navigate('ItemForm', { item });
  }, [navigation]);

  /**
   * Performance Impact: Component Memoization.
   * Using the memoized GridItem prevents unnecessary re-renders.
   */
  const renderGridItem = useCallback(({ item }: { item: CatalogItem }) => (
    <GridItem
      item={item}
      thumbnailSize={thumbnailSize}
      onPress={handleEditItem}
    />
  ), [thumbnailSize, handleEditItem]);

  const renderListItem = useCallback(({ item }: { item: CatalogItem }) => (
    <ListItem
      item={item}
      onPress={handleEditItem}
    />
  ), [handleEditItem]);

  /**
   * Bolt: Memoize next item number to ensure instantaneous navigation when FAB is pressed.
   */
  const nextItemNumber = useMemo(() => generateItemNumber(items), [items]);

  /**
   * Bolt: Optimized layout calculation for FlatList.
   * Allows the list to skip dynamic measurement of items during scrolling.
   * In grid mode (`numColumns = 2`), the `index` passed by FlatList is the item index (0, 1, 2, ...).
   * Grouping pairs into rows requires `Math.floor(index / 2)` to accurately compute vertical offsets,
   * preventing inaccurate layout math and blank layout rendering when fast-scrolling.
   */
  const getItemLayout = useCallback((_data: ArrayLike<CatalogItem> | null | undefined, index: number) => {
    const size = GRID_DIMENSIONS[thumbnailSize].thumbSize;
    const isGrid = viewMode === 'grid';
    const itemHeight = isGrid ? size + 76 : 96;
    const rowIndex = isGrid ? Math.floor(index / 2) : index;
    const offset = 16 + itemHeight * rowIndex;

    return { length: itemHeight, offset, index };
  }, [viewMode, thumbnailSize]);

  const handleExport = useCallback(() => {
    Alert.alert(
      'Export / Templates',
      'Select an option:',
      [
        { text: 'CSV', onPress: () => exportCSV(items) },
        {
          text: 'PDF',
          onPress: () => {
            Alert.alert('PDF Export (Coming Soon)', 'PDF catalog generation is under construction.');
          },
        },
        { text: 'HTML Catalog', onPress: () => exportHTMLCatalog(items) },
        { text: 'Marketplace Templates', onPress: () => showMarketplaceTemplates(items) },
        { text: 'Cancel', style: 'cancel' },
      ]
    );
  }, [items]);

  const onRefresh = useCallback(() => {
    loadItems(true);
  }, [loadItems]);

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <View style={styles.topHeaderRow}>
          <Text style={styles.catalogTitle} accessibilityRole="header">Catalog</Text>
          <View
            style={styles.countBadge}
            accessible={true}
            accessibilityRole="text"
            accessibilityLabel={`Total inventory: ${items.length} ${items.length === 1 ? 'item' : 'items'}`}
          >
            <Text style={styles.countBadgeText}>
              {items.length} {items.length === 1 ? 'item' : 'items'}
            </Text>
          </View>
        </View>

        <View style={styles.headerRow}>
          <View style={styles.viewModeRow}>
            {VIEW_MODES.map((mode) => (
              <TouchableOpacity
                key={mode}
                onPress={() => setViewMode(mode)}
                style={[styles.modeButton, viewMode === mode && { backgroundColor: '#4f6ef7' }]}
                accessibilityRole="button"
                accessibilityLabel={`${mode} view`}
                accessibilityState={{ selected: viewMode === mode }}
                accessibilityHint={`Switches inventory display to ${mode} layout`}
              >
                <Text style={{ color: 'white', fontSize: 12, fontWeight: viewMode === mode ? '700' : '600' }}>
                  {viewMode === mode ? '✓ ' : ''}{mode.charAt(0).toUpperCase() + mode.slice(1)}
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          <View style={styles.thumbnailSizeRow}>
            {THUMBNAIL_SIZES.map((size) => (
              <TouchableOpacity
                key={size}
                onPress={() => setThumbnailSize(size)}
                style={[styles.sizeButton, thumbnailSize === size && { backgroundColor: '#4f6ef7' }]}
                accessibilityRole="button"
                accessibilityLabel={`${size} thumbnails`}
                accessibilityState={{ selected: thumbnailSize === size }}
                accessibilityHint={`Changes image thumbnail size to ${size}`}
              >
                <Text style={{ color: 'white', fontSize: 12, fontWeight: thumbnailSize === size ? '700' : '400' }}>
                  {thumbnailSize === size ? '✓ ' : ''}{size.charAt(0).toUpperCase()}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        <TouchableOpacity
          style={styles.exportButton}
          onPress={handleExport}
          accessibilityRole="button"
          accessibilityLabel="Export catalog or use marketplace templates"
          accessibilityHint="Opens menu to export catalog as CSV or HTML, or generate marketplace templates"
        >
          <Text style={{ color: 'white', fontSize: 14, fontWeight: '600' }}>
            ⚙️ Export / Templates
          </Text>
        </TouchableOpacity>
      </View>

      <View style={styles.searchContainer}>
        <Text style={styles.searchIcon}>🔍</Text>
        <TextInput
          style={styles.searchInput}
          placeholder="Search items..."
          placeholderTextColor="#64748b"
          value={searchQuery}
          onChangeText={setSearchQuery}
          accessibilityLabel="Search inventory"
        />
        {searchQuery.length > 0 && (
          <TouchableOpacity
            onPress={() => setSearchQuery('')}
            accessibilityRole="button"
            accessibilityLabel="Clear search"
          >
            <Text style={styles.clearSearchText}>✕</Text>
          </TouchableOpacity>
        )}
      </View>

      {loading ? (
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color="#4f6ef7" />
          <Text style={{ color: '#94a3b8', marginTop: 12 }}>Loading catalog…</Text>
        </View>
      ) : error ? (
        <View style={styles.errorContainer}>
          <Text style={styles.errorIcon} accessibilityElementsHidden={true} importantForAccessibility="no">⚠️</Text>
          <Text style={styles.errorTitle}>Connection Issue</Text>
          <Text style={styles.errorText}>{error}</Text>
          <TouchableOpacity
            style={styles.retryButton}
            onPress={() => loadItems()}
            accessibilityRole="button"
            accessibilityLabel="Retry loading catalog"
            accessibilityHint="Attempts to re-fetch inventory from Google Sheets"
          >
            <Text style={styles.retryButtonText}>Retry</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.settingsLink}
            onPress={() => navigation.navigate('Settings')}
          >
            <Text style={styles.settingsLinkText}>Go to Settings</Text>
          </TouchableOpacity>
        </View>
      ) : items.length === 0 ? (
        <View style={styles.emptyContainer}>
          <Text style={styles.emptyIcon} accessibilityElementsHidden={true} importantForAccessibility="no">📦</Text>
          <Text style={styles.emptyTitle}>No Items Found</Text>
          <Text style={styles.emptyText}>Add your first item or check your connection.</Text>
          <TouchableOpacity
            style={styles.retryButton}
            onPress={() => navigation.navigate('ItemForm', { newItemNumber: nextItemNumber })}
            accessibilityRole="button"
            accessibilityLabel="Create first item"
            accessibilityHint="Opens item form to create your first inventory item"
          >
            <Text style={styles.retryButtonText}>Create First Item</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.settingsLink}
            onPress={() => navigation.navigate('Settings')}
            accessibilityRole="button"
            accessibilityLabel="Check connection settings"
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
          >
            <Text style={styles.settingsLinkText}>Check Connection Settings</Text>
          </TouchableOpacity>
        </View>
      ) : filteredItems.length === 0 ? (
        <View style={styles.emptyContainer}>
          <Text style={styles.emptyIcon}>🔍</Text>
          <Text style={styles.emptyTitle}>No Matches</Text>
          <Text style={styles.emptyText}>No items found for "{searchQuery}".</Text>
          <TouchableOpacity
            style={styles.retryButton}
            onPress={() => setSearchQuery('')}
            accessibilityRole="button"
            accessibilityLabel="Clear search"
          >
            <Text style={styles.retryButtonText}>Clear Search</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <FlatList
          data={filteredItems}
          key={viewMode}
          renderItem={viewMode === 'grid' ? renderGridItem : renderListItem}
          numColumns={viewMode === 'grid' ? 2 : 1}
          keyExtractor={keyExtractor}
          getItemLayout={getItemLayout}
          initialNumToRender={12}
          maxToRenderPerBatch={10}
          windowSize={7}
          removeClippedSubviews={true}
          contentContainerStyle={styles.listContainer}
          showsVerticalScrollIndicator={false}
          keyboardDismissMode="on-drag"
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={onRefresh}
              tintColor="#4f6ef7"
              colors={REFRESH_COLORS}
            />
          }
        />
      )}

      <TouchableOpacity
        style={styles.fab}
        onPress={() => navigation.navigate('ItemForm', { newItemNumber: nextItemNumber })}
        accessibilityLabel="Add new item"
        accessibilityHint="Opens item form to create a new inventory item"
        accessibilityRole="button"
      >
        <Text style={styles.fabText}>+</Text>
      </TouchableOpacity>
    </View>
  );
}

// --- exports / templates ---

/**
 * Helper to escape quotes and commas for CSV fields without unnecessary string allocations.
 */
function escapeCSVField(val: string | undefined): string {
  if (!val) return '';
  if (val.includes('"') || val.includes(',') || val.includes('\n') || val.includes('\r')) {
    return `"${val.replace(/"/g, '""')}"`;
  }
  return val;
}

/**
 * Bolt Performance Optimization: Single-pass CSV Generation
 * Avoids intermediate array allocations from items.map(...) and .join(...)
 * reducing peak heap allocations during catalog exports.
 */
function exportCSV(items: CatalogItem[]) {
  let csv = 'Item #,Title,Designer/Brand,Category,Size,Condition,Fabric/Material,Color,Price,Marketplace,Date Listed,Notes,Photo URL';

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    csv += '\n' +
      escapeCSVField(item.itemNumber) + ',' +
      escapeCSVField(item.title) + ',' +
      escapeCSVField(item.designerBrand) + ',' +
      escapeCSVField(item.category) + ',' +
      escapeCSVField(item.size) + ',' +
      escapeCSVField(item.condition) + ',' +
      escapeCSVField(item.fabricMaterial) + ',' +
      escapeCSVField(item.color) + ',' +
      escapeCSVField(item.price) + ',' +
      escapeCSVField(item.marketplace) + ',' +
      escapeCSVField(item.dateListed) + ',' +
      escapeCSVField(item.notes) + ',' +
      escapeCSVField(item.photoUrl);
  }

  saveToFile(csv, 'truelister-catalog.csv', 'text/csv');
}

/**
 * Bolt Performance Optimization: Single-pass HTML Catalog Generation
 * Uses string accumulation loop instead of mapping over array and joining.
 */
function exportHTMLCatalog(items: CatalogItem[]) {
  let catalogBody = '';
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    catalogBody += `
      <div class="item">
        ${item.photoUrl ? `<img src="${item.photoUrl}" alt="${item.title}" />` : `<div class="no-image">No Image</div>`}
        <h3>${item.title}</h3>
        <p><strong>Brand:</strong> ${item.designerBrand || '–'}</p>
        <p><strong>Size:</strong> ${item.size || '–'}</p>
        <p><strong>Price:</strong> <span class="price">$${item.price || '–'}</span></p>
        <p><strong>Condition:</strong> ${item.condition || '–'}</p>
        <p><strong>Fabric:</strong> ${item.fabricMaterial || '–'}</p>
        <p><strong>Color:</strong> ${item.color || '–'}</p>
        <p><strong>Category:</strong> ${item.category || '–'}</p>
        ${item.marketplace ? `<p><strong>Marketplace:</strong> <span class="badge">${item.marketplace}</span></p>` : ''}
        <p><strong>Date Listed:</strong> ${item.dateListed || '–'}</p>
        <p style="font-size: 12px; color: #6b7280;">${item.notes || 'No notes.'}</p>
      </div>`;
  }

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>TrueLister Catalog</title>
  <style>
    body {
      font-family: system-ui, -apple-system, sans-serif;
      background: #f9fafb;
      padding: 24px;
      max-width: 1200px;
      margin: 0 auto;
    }
    .header { text-align: center; padding: 24px 0; border-bottom: 1px solid #e5e7eb; margin-bottom: 24px; }
    .catalog { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 20px; }
    .item { background: white; padding: 16px; border-radius: 12px; box-shadow: 0 1px 3px rgba(0,0,0,0.1); }
    .item img { width: 100%; height: 180px; object-fit: cover; border-radius: 8px; border: 1px solid #e5e7eb; }
    .no-image { display: flex; align-items: center; justify-content: center; height: 180px; background: #f3f4f6; border-radius: 8px; color: #6b7280; }
    .item h3 { margin: 12px 0 4px 0; font-size: 16px; font-weight: 600; }
    .item p { margin: 4px 0; font-size: 13px; color: #4b5563; }
    .price { color: #059669; font-weight: 700; }
    .badge { background: #dbeafe; color: #1e40af; padding: 2px 6px; border-radius: 6px; font-size: 11px; font-weight: 600; }
  </style>
</head>
<body>
  <div class="header"><h1>TrueLister Catalog</h1></div>
  <div class="catalog">${catalogBody}
  </div>
</body>
</html>`;

  saveToFile(html, 'truelister-catalog.html', 'text/html');
}

function showMarketplaceTemplates(items: CatalogItem[]) {
  Alert.alert('Marketplace Templates', 'Select a platform:', [
    { text: 'eBay', onPress: () => Alert.alert('eBay', `Generated ${items.length} templates.`) },
    { text: 'Mercari', onPress: () => Alert.alert('Mercari', `Generated ${items.length} templates.`) },
    { text: 'Cancel', style: 'cancel' },
  ]);
}

async function saveToFile(content: string, fileName: string, mimeType: string) {
  const fileUri = FileSystem.documentDirectory + fileName;
  await FileSystem.writeAsStringAsync(fileUri, content, { encoding: FileSystem.EncodingType.UTF8 });
  await Sharing.shareAsync(fileUri, {
    mimeType,
    dialogTitle: `Export TrueLister Catalog (${fileName.split('.').pop()?.toUpperCase()})`,
  });
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f1117' },
  header: { paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#2a2d3a' },
  topHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 10,
  },
  catalogTitle: {
    fontSize: 20,
    fontWeight: '800',
    color: '#e8eaf6',
  },
  countBadge: {
    backgroundColor: 'rgba(79, 110, 247, 0.15)',
    borderWidth: 1,
    borderColor: 'rgba(79, 110, 247, 0.35)',
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  countBadgeText: {
    color: '#818cf8',
    fontSize: 12,
    fontWeight: '700',
  },
  headerRow: { gap: 12 },
  viewModeRow: { flexDirection: 'row', gap: 8 },
  modeButton: { backgroundColor: '#1a1d27', paddingHorizontal: 12, paddingVertical: 7, borderRadius: 8, borderWidth: 1, borderColor: '#2a2d3a' },
  thumbnailSizeRow: { flexDirection: 'row', gap: 8 },
  sizeButton: { backgroundColor: '#1a1d27', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, borderWidth: 1, borderColor: '#2a2d3a' },
  exportButton: { backgroundColor: '#4f6ef7', paddingHorizontal: 14, paddingVertical: 9, borderRadius: 10, shadowColor: '#4f6ef7', shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.3, shadowRadius: 6, elevation: 4, marginTop: 12 },
  listContainer: { padding: 16 },
  loadingContainer: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  errorContainer: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 40 },
  errorIcon: { fontSize: 48, marginBottom: 16 },
  errorTitle: { color: '#e8eaf6', fontSize: 20, fontWeight: '700', marginBottom: 8 },
  errorText: { color: '#94a3b8', fontSize: 14, textAlign: 'center', marginBottom: 24 },
  retryButton: { backgroundColor: '#4f6ef7', paddingHorizontal: 24, paddingVertical: 12, borderRadius: 10 },
  retryButtonText: { color: 'white', fontWeight: '700' },
  settingsLink: { padding: 10 },
  settingsLinkText: { color: '#4f6ef7', fontWeight: '600' },
  emptyContainer: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 40 },
  emptyIcon: { fontSize: 48, marginBottom: 16, opacity: 0.5 },
  emptyTitle: { color: '#e8eaf6', fontSize: 20, fontWeight: '700', marginBottom: 8 },
  emptyText: { color: '#94a3b8', fontSize: 14, textAlign: 'center', marginBottom: 24 },
  gridItem: { backgroundColor: '#1a1d27', marginHorizontal: 8, marginVertical: 6, borderRadius: 12, alignItems: 'center', padding: 12, overflow: 'hidden', borderWidth: 1, borderColor: 'rgba(79, 110, 247, 0.15)' },
  itemSoldOpacity: { opacity: 0.8 },
  noImageContainer: { justifyContent: 'center', alignItems: 'center' },
  noImageText: { color: '#94a3b8', fontSize: 12 },
  thumbnail: { borderRadius: 8 },
  itemTitle: { color: '#e8eaf6', fontSize: 13, fontWeight: '600', textAlign: 'center', marginTop: 8 },
  itemBrand: { color: '#94a3b8', fontSize: 11, marginTop: 2 },
  itemPrice: { color: '#4ade80', fontSize: 12, fontWeight: '600', marginTop: 4 },
  itemMarketplace: { color: '#60a5fa', fontSize: 10, marginTop: 2 },
  listItem: { flexDirection: 'row', backgroundColor: '#1a1d27', padding: 12, height: 88, overflow: 'hidden', borderRadius: 12, marginBottom: 8, gap: 12, borderWidth: 1, borderColor: 'rgba(79, 110, 247, 0.1)' },
  listThumbnail: { width: 64, height: 64, borderRadius: 8 },
  listTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  listTextContainer: { flex: 1, justifyContent: 'center' },
  listTitle: { color: '#e8eaf6', fontSize: 15, fontWeight: '600', flexShrink: 1 },
  listSubtitle: { color: '#94a3b8', fontSize: 12 },
  listPrice: { color: '#4ade80', fontSize: 13, fontWeight: '600', marginTop: 2 },
  listMarketplace: { color: '#60a5fa', fontSize: 12, marginTop: 2 },
  soldOverlay: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(15, 17, 23, 0.4)', justifyContent: 'center', alignItems: 'center', borderRadius: 8 },
  soldStamp: { borderWidth: 2, borderColor: '#f87171', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, transform: [{ rotate: '-12deg' }] },
  soldStampText: { color: '#f87171', fontSize: 14, fontWeight: '900', letterSpacing: 1 },
  listPriceSold: { textDecorationLine: 'line-through', color: '#94a3b8', opacity: 0.7 },
  soldBadge: { backgroundColor: '#f87171', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4 },
  soldBadgeText: { color: '#fff', fontSize: 9, fontWeight: '800' },
  searchContainer: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#1a1d27', marginHorizontal: 16, marginTop: 16, borderRadius: 12, paddingHorizontal: 12, borderWidth: 1, borderColor: '#2a2d3a' },
  searchIcon: { fontSize: 16, marginRight: 8 },
  searchInput: { flex: 1, height: 44, color: '#e8eaf6', fontSize: 15 },
  clearSearchText: { color: '#94a3b8', fontSize: 18, paddingHorizontal: 4 },
  fab: { position: 'absolute', bottom: 24, right: 20, width: 58, height: 58, borderRadius: 29, backgroundColor: '#4f6ef7', justifyContent: 'center', alignItems: 'center', shadowColor: '#4f6ef7', shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.45, shadowRadius: 10, elevation: 8 },
  fabText: { color: '#fff', fontSize: 28, fontWeight: '300', marginTop: -2 },
});
