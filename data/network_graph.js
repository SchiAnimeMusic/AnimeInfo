(function () {
  const SEARCH_PAGE_SIZE = 50;
  const RELATED_BATCH_SIZE = 10;
  const SUGGESTION_LIMIT = 10;

  const statusEl = document.getElementById('status');
  const container = document.getElementById('network');
  const searchInput = document.getElementById('searchInput');
  const searchBtn = document.getElementById('searchBtn');
  const clearSearchBtn = document.getElementById('clearSearchBtn');
  const searchSuggestions = document.getElementById('searchSuggestions');
  const loadingEl = document.getElementById('loading');
  const detailPanel = document.getElementById('detailPanel');
  const detailTitle = document.getElementById('detailTitle');
  const detailMeta = document.getElementById('detailMeta');
  const detailOpen = document.getElementById('detailOpen');
  const detailRelated = document.getElementById('detailRelated');
  const videoListItems = document.getElementById('videoListItems');
  const videoListCount = document.getElementById('videoListCount');

  let fullData = null;
  let network = null;
  let renderedNodes = null;
  let labelsEnabled = true;
  let hoveredNodeId = null;
  let selectedNodeId = null;
  let searchMatches = [];
  let visibleResultCount = SEARCH_PAGE_SIZE;
  let currentVideoKey = null;
  let relatedVideos = [];
  let relatedShownCount = 0;
  let suggestionTimer = null;

  const nodeByKey = new Map();
  const videoByKey = new Map();
  const seriesByVideo = new Map();
  const seriesByKey = new Map();
  const channelsByVideo = new Map();
  const videosBySeries = new Map();
  const videosByChannel = new Map();

  function nodeKey(id) {
    return String(id);
  }

  function normalizeSearchKeyword(value) {
    return String(value || '').normalize('NFKC').trim().toLocaleLowerCase();
  }

  function getSeriesKey(node) {
    return String(node.series_key || node.anime_key || node.series_name || node.label || '').trim();
  }

  function indexGraphData(data) {
    data.nodes.forEach(node => {
      nodeByKey.set(nodeKey(node.id), node);
      if (node.type !== 'anime') return;

      const videoKey = nodeKey(node.id);
      videoByKey.set(videoKey, node);
      const seriesKey = getSeriesKey(node);
      seriesByVideo.set(videoKey, seriesKey);

      if (!videosBySeries.has(seriesKey)) videosBySeries.set(seriesKey, new Set());
      videosBySeries.get(seriesKey).add(videoKey);

      if (!seriesByKey.has(seriesKey)) {
        seriesByKey.set(seriesKey, {
          id: `series:${seriesKey}`,
          type: 'series',
          label: node.series_name || node.series_key || node.anime_key || seriesKey,
          series_key: seriesKey,
        });
      }
    });

    data.edges.forEach(edge => {
      const fromNode = nodeByKey.get(nodeKey(edge.from));
      const toNode = nodeByKey.get(nodeKey(edge.to));
      if (!fromNode || !toNode) return;

      let channel;
      let video;
      if (fromNode.type === 'channel' && toNode.type === 'anime') {
        channel = fromNode;
        video = toNode;
      } else if (toNode.type === 'channel' && fromNode.type === 'anime') {
        channel = toNode;
        video = fromNode;
      } else {
        return;
      }

      const videoKey = nodeKey(video.id);
      const channelKey = nodeKey(channel.id);
      if (!channelsByVideo.has(videoKey)) channelsByVideo.set(videoKey, new Map());
      channelsByVideo.get(videoKey).set(channelKey, channel);

      if (!videosByChannel.has(channelKey)) videosByChannel.set(channelKey, new Set());
      videosByChannel.get(channelKey).add(videoKey);
    });
  }

  function getChannelsForVideo(videoKey) {
    return Array.from(channelsByVideo.get(videoKey)?.values() || []);
  }

  function getVideoSearchScore(video, keyword) {
    const title = normalizeSearchKeyword(video.label || video.title);
    const series = normalizeSearchKeyword(video.series_name || video.series_key || video.anime_key);
    const channelNames = getChannelsForVideo(nodeKey(video.id))
      .map(channel => normalizeSearchKeyword(channel.label || channel.title));

    let score = 0;
    if (title === keyword) score = Math.max(score, 300);
    else if (title.includes(keyword)) score = Math.max(score, 200);
    if (series && series.includes(keyword)) score = Math.max(score, 150);
    if (channelNames.some(name => name.includes(keyword))) score = Math.max(score, 100);
    return score;
  }

  function getSearchMatches(data, keyword) {
    const normalizedKeyword = normalizeSearchKeyword(keyword);
    if (!normalizedKeyword) return [];

    return data.nodes
      .filter(node => node.type === 'anime')
      .map(node => ({ node, score: getVideoSearchScore(node, normalizedKeyword) }))
      .filter(result => result.score > 0)
      .sort((left, right) => (
        right.score - left.score
        || Number(right.node.metric_value || 0) - Number(left.node.metric_value || 0)
        || String(left.node.label || '').localeCompare(String(right.node.label || ''), 'ja')
      ))
      .map(result => result.node);
  }

  function escapeHTML(value) {
    return String(value).replace(/[&<>"']/g, character => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[character]));
  }

  function wrapGraphLabel(value, maxChars = 18) {
    const characters = Array.from(String(value || ''));
    if (characters.length <= maxChars) return characters.join('');

    const lines = [];
    for (let index = 0; index < characters.length; index += maxChars) {
      lines.push(characters.slice(index, index + maxChars).join(''));
    }
    return lines.join('\n');
  }

  function openYouTube(url) {
    if (!url) return;
    const newWindow = window.open(url, '_blank');
    if (newWindow) {
      newWindow.opener = null;
    } else {
      window.location.assign(url);
    }
  }

  function clearSearchState() {
    searchSuggestions.classList.remove('visible');
    searchSuggestions.replaceChildren();
  }

  function clearGraph() {
    if (!network) return;
    network.setData({
      nodes: new vis.DataSet([]),
      edges: new vis.DataSet([]),
    });
    renderedNodes = null;
  }

  function resetExploration() {
    currentVideoKey = null;
    relatedVideos = [];
    relatedShownCount = 0;
    hoveredNodeId = null;
    selectedNodeId = null;
    detailPanel.classList.remove('visible');
    detailRelated.hidden = true;
    detailOpen.hidden = true;
    detailOpen.removeAttribute('href');
    clearGraph();
  }

  function updateVideoList() {
    const total = searchMatches.length;
    const visible = Math.min(visibleResultCount, total);
    videoListCount.textContent = `${visible} / ${total}件`;
    videoListItems.replaceChildren();

    if (total === 0) {
      const message = document.createElement('div');
      message.className = 'detail-meta';
      message.style.padding = '8px';
      message.textContent = searchInput.value.trim()
        ? '一致する動画はありません。'
        : '作品名・曲名・チャンネル名などで検索してください。';
      videoListItems.append(message);
      return;
    }

    searchMatches.slice(0, visible).forEach(video => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'video-list-item';
      button.dataset.videoId = nodeKey(video.id);
      button.title = video.label || video.title || '';

      const title = document.createElement('span');
      title.className = 'video-list-item-title';
      title.textContent = video.label || video.title || String(video.id);

      const meta = document.createElement('span');
      meta.className = 'video-list-item-meta';
      meta.textContent = `${Number(video.metric_value || 0).toLocaleString()}回再生`;

      button.append(title, meta);
      button.addEventListener('click', () => selectVideo(video));
      videoListItems.append(button);
    });

    if (visible < total) {
      const moreButton = document.createElement('button');
      moreButton.type = 'button';
      moreButton.className = 'video-list-load-more';
      moreButton.textContent = `さらに${SEARCH_PAGE_SIZE}件表示（残り${total - visible}件）`;
      moreButton.addEventListener('click', () => {
        visibleResultCount = Math.min(visibleResultCount + SEARCH_PAGE_SIZE, total);
        updateVideoList();
      });
      videoListItems.append(moreButton);
    }
  }

  function renderSearchSuggestions(candidates) {
    searchSuggestions.replaceChildren();
    if (candidates.length === 0) {
      searchSuggestions.classList.remove('visible');
      return;
    }

    candidates.slice(0, SUGGESTION_LIMIT).forEach(video => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'search-suggestion';
      button.textContent = video.label || video.title || String(video.id);
      button.addEventListener('click', () => {
        searchInput.value = video.label || video.title || '';
        clearSearchState();
        performSearch();
      });
      searchSuggestions.append(button);
    });
    searchSuggestions.classList.add('visible');
  }

  function performSearch() {
    if (!fullData) return;
    window.clearTimeout(suggestionTimer);
    clearSearchState();
    resetExploration();
    searchMatches = getSearchMatches(fullData, searchInput.value);
    visibleResultCount = SEARCH_PAGE_SIZE;
    updateVideoList();

    const query = searchInput.value.trim();
    if (!query) {
      statusEl.textContent = `検索して動画を選択してください（全${videoByKey.size.toLocaleString()}動画）`;
      return;
    }

    statusEl.textContent = searchMatches.length
      ? `「${query}」の検索結果: ${searchMatches.length.toLocaleString()}件。動画を選択して関連情報をたどれます。`
      : `「${query}」に一致する動画は見つかりませんでした。`;
  }

  function getRelatedVideos(video) {
    const seedKey = nodeKey(video.id);
    const scores = new Map();

    function addRelated(videoKeys, weight) {
      videoKeys.forEach(videoKey => {
        if (videoKey === seedKey) return;
        scores.set(videoKey, (scores.get(videoKey) || 0) + weight);
      });
    }

    const seriesKey = seriesByVideo.get(seedKey);
    if (seriesKey) addRelated(videosBySeries.get(seriesKey) || new Set(), 2);
    getChannelsForVideo(seedKey).forEach(channel => {
      addRelated(videosByChannel.get(nodeKey(channel.id)) || new Set(), 1);
    });

    return Array.from(scores, ([videoKey, score]) => ({
      node: videoByKey.get(videoKey),
      score,
    }))
      .filter(result => result.node)
      .sort((left, right) => (
        right.score - left.score
        || Number(right.node.metric_value || 0) - Number(left.node.metric_value || 0)
        || String(left.node.label || '').localeCompare(String(right.node.label || ''), 'ja')
      ))
      .map(result => result.node);
  }

  function createSeriesNode(seriesKey, visibleCount) {
    const series = seriesByKey.get(seriesKey);
    if (!series) return null;
    if (visibleCount === undefined) return series;

    const totalCount = videosBySeries.get(seriesKey)?.size || visibleCount;
    return {
      ...series,
      label: `${series.label} (${visibleCount}/${totalCount})`,
    };
  }

  function layoutGraph(nodes, edges, includeRelations) {
    const videos = nodes.filter(node => node.type === 'anime');
    const channelNodes = nodes.filter(node => node.type === 'channel');
    const positions = new Map();

    if (!includeRelations) {
      videos.forEach(node => positions.set(nodeKey(node.id), { x: 0, y: 0 }));
    } else {
      const groups = new Map();
      videos.forEach(video => {
        const key = seriesByVideo.get(nodeKey(video.id)) || '';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(video);
      });

      const orderedGroups = Array.from(groups, ([key, groupVideos]) => ({
        key,
        videos: groupVideos.sort((left, right) => (
          Number(left.season_order ?? 99) - Number(right.season_order ?? 99)
          || Number(left.priority_order ?? 99) - Number(right.priority_order ?? 99)
          || Number(right.metric_value || 0) - Number(left.metric_value || 0)
          || String(left.label || '').localeCompare(String(right.label || ''), 'ja')
        )),
      })).sort((left, right) => (
        String(seriesByKey.get(left.key)?.label || left.key)
          .localeCompare(String(seriesByKey.get(right.key)?.label || right.key), 'ja')
      ));

      let yOffset = 0;
      for (let rowStart = 0; rowStart < orderedGroups.length; rowStart += 3) {
        const rowGroups = orderedGroups.slice(rowStart, rowStart + 3);
        const rowHeights = rowGroups.map(group => Math.max(170, Math.ceil(group.videos.length / 4) * 125 + 50));
        const rowHeight = Math.max(...rowHeights);

        rowGroups.forEach((group, columnIndex) => {
          const baseX = 320 + columnIndex * 950;
          const seriesNode = createSeriesNode(group.key);
          if (seriesNode) {
            positions.set(nodeKey(seriesNode.id), { x: baseX + 330, y: yOffset + 20 });
          }
          group.videos.forEach((video, index) => {
            positions.set(nodeKey(video.id), {
              x: baseX + (index % 4) * 165,
              y: yOffset + 75 + Math.floor(index / 4) * 125,
            });
          });
        });

        yOffset += rowHeight + 80;
      }

      const channelX = 0;
      const sortedChannels = channelNodes.slice().sort((left, right) => (
        String(left.label || '').localeCompare(String(right.label || ''), 'ja')
      ));
      sortedChannels.forEach((channel, index) => {
        positions.set(nodeKey(channel.id), {
          x: channelX,
          y: sortedChannels.length > 1
            ? (index * Math.max(yOffset - 80, 180)) / (sortedChannels.length - 1)
            : Math.max((yOffset - 80) / 2, 0),
        });
      });
    }

    return {
      nodes: nodes.map(node => {
        const position = positions.get(nodeKey(node.id)) || { x: 0, y: 0 };
        const isVideo = node.type === 'anime';
        const isChannel = node.type === 'channel';
        const displayLabel = node.label || node.title || node.series_name || String(node.id);

        return {
          ...node,
          displayLabel,
          label: labelsEnabled && node.type === 'series' ? wrapGraphLabel(displayLabel) : '',
          x: position.x,
          y: position.y,
          fixed: { x: true, y: true },
          shape: isVideo ? 'image' : isChannel ? 'circularImage' : 'box',
          image: isVideo || isChannel ? node.image : undefined,
          size: isVideo || isChannel ? 48 : undefined,
          color: isVideo
            ? { background: '#f59e0b', border: '#d97706' }
            : isChannel
              ? { background: '#4f83cc', border: '#315f9e' }
              : { background: '#f3e8ff', border: '#7c3aed' },
          font: {
            face: 'Segoe UI, Yu Gothic UI, sans-serif',
            color: '#172033',
            size: 12,
            multi: false,
          },
          margin: isVideo || isChannel ? 4 : 10,
          title: escapeHTML(displayLabel),
        };
      }),
      edges: edges.map(edge => ({
        ...edge,
        label: '',
        arrows: '',
        smooth: false,
        color: '#9ca3af',
        width: 1,
      })),
    };
  }

  function buildVisibleGraph(videoKeys, includeRelations) {
    const videos = Array.from(videoKeys)
      .map(videoKey => videoByKey.get(videoKey))
      .filter(Boolean);
    const nodes = videos.slice();
    const nodeKeys = new Set(videos.map(node => nodeKey(node.id)));
    const edges = [];

    if (includeRelations) {
      const visibleSeriesCounts = new Map();
      videos.forEach(video => {
        const seriesKey = seriesByVideo.get(nodeKey(video.id));
        if (seriesKey) {
          visibleSeriesCounts.set(seriesKey, (visibleSeriesCounts.get(seriesKey) || 0) + 1);
        }
      });

      videos.forEach(video => {
        const videoKey = nodeKey(video.id);
        const seriesKey = seriesByVideo.get(videoKey);
        if (seriesKey) {
          const seriesNode = createSeriesNode(seriesKey, visibleSeriesCounts.get(seriesKey));
          if (seriesNode && !nodeKeys.has(nodeKey(seriesNode.id))) {
            nodes.push(seriesNode);
            nodeKeys.add(nodeKey(seriesNode.id));
          }
        }

        getChannelsForVideo(videoKey).forEach(channel => {
          const channelKey = nodeKey(channel.id);
          if (!nodeKeys.has(channelKey)) {
            nodes.push(channel);
            nodeKeys.add(channelKey);
          }
          edges.push({ from: channel.id, to: video.id });
        });
      });
    }

    return layoutGraph(nodes, edges, includeRelations);
  }

  function highlightSeries(seriesKey) {
    if (!renderedNodes) return;
    renderedNodes.forEach(node => {
      if (node.type !== 'anime') return;
      const isRelated = Boolean(
        seriesKey && seriesByVideo.get(nodeKey(node.id)) === seriesKey
      );
      renderedNodes.update({
        id: node.id,
        color: isRelated
          ? { background: '#fff7ed', border: '#7c3aed' }
          : { background: '#f59e0b', border: '#d97706' },
        borderWidth: isRelated ? 3 : 1,
      });
    });
  }

  function updateNodeLabel(id) {
    if (!renderedNodes) return;
    const node = renderedNodes.get(id);
    if (!node) return;
    const shouldShow = labelsEnabled && (
      node.type === 'series'
      || nodeKey(id) === nodeKey(hoveredNodeId)
      || nodeKey(id) === nodeKey(selectedNodeId)
    );
    renderedNodes.update({ id, label: shouldShow ? wrapGraphLabel(node.displayLabel) : '' });
  }

  function updateRelatedButton() {
    if (!currentVideoKey) {
      detailRelated.hidden = true;
      return;
    }

    detailRelated.hidden = false;
    const remaining = relatedVideos.length - relatedShownCount;
    detailRelated.disabled = remaining <= 0;
    if (relatedVideos.length === 0) {
      detailRelated.textContent = '関連動画はありません';
    } else if (relatedShownCount === 0) {
      detailRelated.textContent = `関連動画を表示（最大${RELATED_BATCH_SIZE}件）`;
    } else if (remaining > 0) {
      detailRelated.textContent = `さらに関連動画を表示（残り${remaining}件）`;
    } else {
      detailRelated.textContent = '関連動画をすべて表示済み';
    }
  }

  function showDetails(node) {
    const isVideo = node.type === 'anime';
    const isSeries = node.type === 'series';
    const label = node.displayLabel || node.label || node.title || '';
    detailTitle.textContent = label;

    if (isVideo) {
      const channelNames = getChannelsForVideo(nodeKey(node.id)).map(channel => channel.label).filter(Boolean);
      const seriesKey = seriesByVideo.get(nodeKey(node.id));
      const seriesName = seriesByKey.get(seriesKey)?.label || '';
      const metrics = Number(node.metric_value || 0).toLocaleString();
      detailMeta.textContent = [
        seriesName,
        channelNames.join('、'),
        `再生回数: ${metrics}回`,
      ].filter(Boolean).join(' / ');
      currentVideoKey = nodeKey(node.id);
      relatedVideos = getRelatedVideos(node);
      relatedShownCount = 0;
    } else {
      const relatedCount = isSeries
        ? (videosBySeries.get(node.series_key)?.size || 0)
        : (videosByChannel.get(nodeKey(node.id))?.size || 0);
      const metric = Number(node.metric_value || 0).toLocaleString();
      detailMeta.textContent = isSeries
        ? `アニメシリーズ / 関連動画 ${relatedCount}件`
        : `チャンネル / 登録者数 ${metric}人 / 投稿動画 ${relatedCount}件`;
      currentVideoKey = null;
      relatedVideos = [];
      relatedShownCount = 0;
    }

    const selectedSeriesKey = isVideo
      ? seriesByVideo.get(nodeKey(node.id))
      : isSeries
        ? node.series_key
        : null;
    highlightSeries(selectedSeriesKey);

    const videoUrl = node.url || '';
    detailOpen.href = videoUrl;
    detailOpen.hidden = !videoUrl;
    detailPanel.classList.add('visible');
    updateRelatedButton();
  }

  function renderGraph(graphData, fit = true) {
    const graph = {
      nodes: new vis.DataSet(graphData.nodes),
      edges: new vis.DataSet(graphData.edges),
    };
    renderedNodes = graph.nodes;

    if (!network) {
      network = new vis.Network(container, graph, {
        physics: { enabled: false },
        interaction: {
          hover: true,
          tooltipDelay: 100,
          dragNodes: false,
          zoomView: true,
          dragView: true,
          navigationButtons: true,
          keyboard: true,
        },
        nodes: {
          borderWidth: 1,
          borderWidthSelected: 3,
          shapeProperties: { useBorderWithImage: true },
        },
        edges: { smooth: false },
        layout: { improvedLayout: false },
      });
      network.on('click', params => {
        if (!params.nodes || params.nodes.length === 0) return;
        const id = params.nodes[0];
        const node = renderedNodes?.get(id);
        if (!node) return;
        if (selectedNodeId !== null) updateNodeLabel(selectedNodeId);
        selectedNodeId = id;
        showDetails(node);
        updateNodeLabel(id);
        if (node.url) openYouTube(node.url);
      });
      network.on('hoverNode', params => {
        hoveredNodeId = params.node;
        updateNodeLabel(hoveredNodeId);
      });
      network.on('blurNode', params => {
        const previousId = params.node;
        if (nodeKey(hoveredNodeId) === nodeKey(previousId)) hoveredNodeId = null;
        updateNodeLabel(previousId);
      });
    } else {
      network.setData(graph);
    }

    if (fit && graphData.nodes.length > 0) {
      network.fit({ animation: false, minZoomLevel: 0.1, maxZoomLevel: 2 });
    }
  }

  function selectVideo(video) {
    resetExploration();
    const videoKey = nodeKey(video.id);
    currentVideoKey = videoKey;
    relatedVideos = getRelatedVideos(video);
    relatedShownCount = 0;
    selectedNodeId = video.id;

    renderGraph(buildVisibleGraph(new Set([videoKey]), false));
    showDetails(video);
    if (network) network.selectNodes([video.id]);
    statusEl.textContent = `選択中: ${video.label || video.title || video.id}。詳細欄から直接の関連動画を表示できます。`;
  }

  function showNextRelatedVideos() {
    if (!currentVideoKey || relatedShownCount >= relatedVideos.length) return;

    const currentScale = network ? network.getScale() : 1;
    const nextCount = Math.min(relatedShownCount + RELATED_BATCH_SIZE, relatedVideos.length);
    const videoKeys = new Set([currentVideoKey]);
    relatedVideos.slice(0, nextCount).forEach(video => videoKeys.add(nodeKey(video.id)));
    relatedShownCount = nextCount;
    selectedNodeId = videoByKey.get(currentVideoKey)?.id || null;

    const graphData = buildVisibleGraph(videoKeys, true);
    renderGraph(graphData);
    highlightSeries(seriesByVideo.get(currentVideoKey));
    if (network && selectedNodeId !== null) {
      network.focus(selectedNodeId, {
        scale: currentScale,
        animation: false,
      });
    }
    if (network && selectedNodeId !== null) network.selectNodes([selectedNodeId]);
    updateRelatedButton();
    statusEl.textContent = `関連動画を${relatedShownCount} / ${relatedVideos.length}件表示中（1回最大${RELATED_BATCH_SIZE}件）`;
  }

  function initializeNetwork() {
    renderGraph({ nodes: [], edges: [] }, false);
  }

  async function loadGraphData() {
    try {
      const graphResponse = await fetch('./network_data.json');
      if (!graphResponse.ok) throw new Error(`HTTP ${graphResponse.status}`);

      const data = await graphResponse.json();
      if (!Array.isArray(data.nodes) || !Array.isArray(data.edges)) {
        throw new Error('ネットワークデータの形式が正しくありません。');
      }

      fullData = data;
      indexGraphData(data);
      initializeNetwork();
      updateVideoList();
      loadingEl.classList.add('hidden');
      statusEl.textContent = `検索して動画を選択してください（全${videoByKey.size.toLocaleString()}動画）`;
    } catch (error) {
      statusEl.textContent = `読み込みに失敗しました: ${error.message}`;
      loadingEl.textContent = `読み込みに失敗しました: ${error.message}`;
      console.error(error);
    }
  }

  searchBtn.addEventListener('click', performSearch);
  clearSearchBtn.addEventListener('click', () => {
    window.clearTimeout(suggestionTimer);
    searchInput.value = '';
    clearSearchState();
    searchMatches = [];
    visibleResultCount = SEARCH_PAGE_SIZE;
    resetExploration();
    updateVideoList();
    statusEl.textContent = `検索して動画を選択してください（全${videoByKey.size.toLocaleString()}動画）`;
  });
  searchInput.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      performSearch();
    }
  });
  searchInput.addEventListener('input', () => {
    if (!fullData) return;
    const keyword = normalizeSearchKeyword(searchInput.value);
    if (!keyword) {
      window.clearTimeout(suggestionTimer);
      clearSearchState();
      return;
    }
    window.clearTimeout(suggestionTimer);
    suggestionTimer = window.setTimeout(() => {
      renderSearchSuggestions(getSearchMatches(fullData, keyword));
    }, 200);
  });

  document.getElementById('zoomInBtn').addEventListener('click', () => {
    if (network) network.moveTo({ scale: network.getScale() * 1.25 });
  });
  document.getElementById('zoomOutBtn').addEventListener('click', () => {
    if (network) network.moveTo({ scale: network.getScale() / 1.25 });
  });
  document.getElementById('fitBtn').addEventListener('click', () => {
    if (network) network.fit({ animation: { duration: 180, easingFunction: 'easeInOutQuad' } });
  });
  document.getElementById('labelsBtn').addEventListener('click', event => {
    labelsEnabled = !labelsEnabled;
    event.currentTarget.setAttribute('aria-pressed', String(labelsEnabled));
    event.currentTarget.textContent = labelsEnabled ? 'ラベル' : 'ラベル OFF';
    if (!renderedNodes) return;
    renderedNodes.forEach(node => updateNodeLabel(node.id));
  });
  document.getElementById('detailClose').addEventListener('click', () => {
    detailPanel.classList.remove('visible');
    if (network) network.unselectAll();
    selectedNodeId = null;
  });
  detailRelated.addEventListener('click', showNextRelatedVideos);
  detailOpen.addEventListener('click', event => {
    event.preventDefault();
    openYouTube(detailOpen.href);
  });
  loadGraphData();
})();
