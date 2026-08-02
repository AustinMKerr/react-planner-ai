import React, {Component} from 'react';
import PropTypes from 'prop-types';
import {bindActionCreators} from 'redux';
import {connect} from 'react-redux';

import Translator from './translator/translator';
import Catalog from './catalog/catalog';
import actions from './actions/export';
import {objectsMap} from './utils/objects-utils';
import {
  ToolbarComponents,
  Content,
  SidebarComponents,
  FooterBarComponents,
  AIComponents
} from './components/export';
import {VERSION} from './version';
import './styles/export';

const {Toolbar} = ToolbarComponents;
const {Sidebar} = SidebarComponents;
const {FooterBar} = FooterBarComponents;
const {AIPanel} = AIComponents;

const toolbarW = 50;
const sidebarW = 300;
const footerBarH= 20;
const aiPanelMinW = 260;
const aiPanelMaxW = 620;

const wrapperStyle = {
  display: 'flex',
  flexFlow: 'row nowrap'
};

class ReactPlanner extends Component {

  constructor(props, context) {
    super(props, context);
    // Drawer visibility and width are pure UI, so they stay out of the planner
    // state — nothing here belongs in the scene, the undo stack, or autosave.
    this.state = {
      aiPanelOpen: props.aiPanelOpen,
      aiPanelWidth: props.aiPanelWidth
    };
    this.toggleAIPanel = this.toggleAIPanel.bind(this);
    this.resizeAIPanel = this.resizeAIPanel.bind(this);
  }

  toggleAIPanel() {
    this.setState(prev => ({ aiPanelOpen: !prev.aiPanelOpen }));
  }

  resizeAIPanel(width) {
    this.setState({
      aiPanelWidth: Math.max(aiPanelMinW, Math.min(aiPanelMaxW, width))
    });
  }

  getChildContext() {
    return {
      ...objectsMap(actions, actionNamespace => this.props[actionNamespace]),
      translator: this.props.translator,
      catalog: this.props.catalog,
    }
  }

  componentWillMount() {
    let {store} = this.context;
    let {projectActions, catalog, stateExtractor, plugins} = this.props;
    plugins.forEach(plugin => plugin(store, stateExtractor));
    projectActions.initCatalog(catalog);
  }

  componentWillReceiveProps(nextProps) {
    let {stateExtractor, state, projectActions, catalog} = nextProps;
    let plannerState = stateExtractor(state);
    let catalogReady = plannerState.getIn(['catalog', 'ready']);
    if (!catalogReady) {
      projectActions.initCatalog(catalog);
    }
  }

  render() {
    let {width, height, state, stateExtractor, aiEnabled, ...props} = this.props;
    let {aiPanelOpen, aiPanelWidth} = this.state;

    let showAI = aiEnabled && aiPanelOpen;
    let aiW = showAI ? aiPanelWidth : 0;

    let contentW = width - toolbarW - sidebarW - aiW;
    let toolbarH = height - footerBarH;
    let contentH = height - footerBarH;
    let sidebarH = height - footerBarH;

    let extractedState = stateExtractor(state);

    return (
      <div style={{...wrapperStyle, height}}>
        <Toolbar
          width={toolbarW}
          height={toolbarH}
          state={extractedState}
          aiEnabled={aiEnabled}
          aiPanelOpen={aiPanelOpen}
          toggleAIPanel={this.toggleAIPanel}
          {...props}
        />
        <Content width={contentW} height={contentH} state={extractedState} {...props} onWheel={event => event.preventDefault()} />
        {showAI ?
          <AIPanel
            width={aiW}
            height={sidebarH}
            state={extractedState}
            onClose={this.toggleAIPanel}
            onResize={this.resizeAIPanel}
            aiActions={props.aiActions}
            projectActions={props.projectActions}
          /> : null}
        <Sidebar width={sidebarW} height={sidebarH} state={extractedState} {...props} />
        <FooterBar width={width} height={footerBarH} state={extractedState} {...props} />
      </div>
    );
  }
}

ReactPlanner.propTypes = {
  translator: PropTypes.instanceOf(Translator),
  catalog: PropTypes.instanceOf(Catalog),
  allowProjectFileSupport: PropTypes.bool,
  plugins: PropTypes.arrayOf(PropTypes.func),
  autosaveKey: PropTypes.string,
  autosaveDelay: PropTypes.number,
  width: PropTypes.number.isRequired,
  height: PropTypes.number.isRequired,
  stateExtractor: PropTypes.func.isRequired,
  toolbarButtons: PropTypes.array,
  sidebarComponents: PropTypes.array,
  footerbarComponents: PropTypes.array,
  customContents: PropTypes.object,
  softwareSignature: PropTypes.string,
  aiEnabled: PropTypes.bool,
  aiPanelOpen: PropTypes.bool,
  aiPanelWidth: PropTypes.number
};

ReactPlanner.contextTypes = {
  store: PropTypes.object.isRequired,
};

ReactPlanner.childContextTypes = {
  ...objectsMap(actions, () => PropTypes.object),
  translator: PropTypes.object,
  catalog: PropTypes.object,
};

ReactPlanner.defaultProps = {
  translator: new Translator(),
  catalog: new Catalog(),
  plugins: [],
  allowProjectFileSupport: true,
  softwareSignature: `React-Planner ${VERSION}`,
  toolbarButtons: [],
  sidebarComponents: [],
  footerbarComponents: [],
  customContents: {},
  // The assistant needs a server, so a consumer of the library without one can
  // turn it off entirely rather than shipping a button that always errors.
  aiEnabled: true,
  aiPanelOpen: false,
  aiPanelWidth: 360,
};

//redux connect
function mapStateToProps(reduxState) {
  return {
    state: reduxState
  }
}

function mapDispatchToProps(dispatch) {
  return objectsMap(actions, actionNamespace => bindActionCreators(actions[actionNamespace], dispatch));
}

export default connect(mapStateToProps, mapDispatchToProps)(ReactPlanner);
